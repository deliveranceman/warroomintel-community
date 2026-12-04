import { normalizeName, GENERIC_BLOCKLIST, buildWindows, scanOnce, isInSupabaseArchive } from './patristicScan'
import { ResearchDropCheckpoint, BUDGET_MS, SCAN_CONCURRENCY } from './researchDropTypes'
import { extractSpiritFromSource } from './extractSpiritFromSource'
import { layer2ToProposedFields } from './layer2ToProposedFields'
import { MODEL_STANDARD } from '../../lib/models'

const CHUNK_SIZE    = 500
const CHUNK_OVERLAP = 50

function toLayer2SourceType(st: string | null): 'academic' | 'occult' | 'ministry' | 'historical' | 'canonical' {
  if (st === 'intelligence') return 'occult'
  if (st === 'ministry')     return 'ministry'
  if (st === 'historical')   return 'historical'
  if (st === 'canonical')    return 'canonical'
  return 'academic'
}

function confToInt(c: string): number {
  return c === 'high' ? 85 : c === 'medium' ? 60 : 30
}

async function checkpointAndRequeue(
  client: any,
  jobId:  string,
  cp:     ResearchDropCheckpoint,
): Promise<void> {
  await client.from('ai_jobs').update({
    status:      'queued',
    stage:       'resuming',
    result_json: cp,
  }).eq('id', jobId)
}

export async function runResearchDropSpirits(client: any, job: any): Promise<void> {
  const jobId      = job.id as string
  const params     = (job.input_params as any) || {}
  const resourceId = (job.resource_id as string) || (params.resourceId as string) || ''
  const userId     = (job.user_id as string) || ''
  const userTier   = (job.tier as string) || ''
  const meta       = { userId, userTier, callType: 'research_drop_spirits' }

  try {
    const runStartedAt = Date.now()

    // ── Stage 1: fetching ─────────────────────────────────────────────────
    await client.from('ai_jobs').update({
      status:     'running',
      started_at: new Date().toISOString(),
      stage:      'fetching',
    }).eq('id', jobId)

    const { data: resource, error: fetchErr } = await client
      .from('resources')
      .select('id,title,author,extracted_text,source_type')
      .eq('id', resourceId)
      .single()

    if (fetchErr || !resource?.extracted_text) {
      throw new Error(`Resource ${resourceId} not found or has no extracted text`)
    }

    const fullText           = resource.extracted_text as string
    const bookTitle          = (resource.title || resource.author || 'Unknown') as string
    const resourceSourceType = (resource?.source_type as string | null) ?? null
    const isAdversarial      = resourceSourceType === 'intelligence'

    // ── Resumption: read prior checkpoint ────────────────────────────────────
    const priorJson             = (job.result_json as Partial<ResearchDropCheckpoint>) || {}
    const isResumption          = priorJson._is_resumption === true
    const resumeCursor          = typeof priorJson._cursor === 'number' ? priorJson._cursor : 0
    const resumeCollected       = Array.isArray(priorJson._partial_collected) ? priorJson._partial_collected : []
    const chunksAlreadyEmbedded = priorJson._chunks_embedded === true
    const resumeInputTokens     = typeof priorJson._total_input_tokens  === 'number' ? priorJson._total_input_tokens  : 0
    const resumeOutputTokens    = typeof priorJson._total_output_tokens === 'number' ? priorJson._total_output_tokens : 0
    const resumeCostUsd         = typeof priorJson._total_cost_usd      === 'number' ? priorJson._total_cost_usd      : 0
    const resumeScanErrors      = Array.isArray(priorJson._scan_errors) ? [...priorJson._scan_errors] : []
    const resumeStagingCursor   = typeof priorJson._staging_cursor === 'number' ? priorJson._staging_cursor : 0

    if (isResumption) {
      console.log(`[research-drop] ${jobId} resuming from cursor=${resumeCursor}, collected=${resumeCollected.length}`)
    }

    await client.from('resources').update({ research_job_id: jobId }).eq('id', resourceId)

    // ── Stage 2: embedding ────────────────────────────────────────────────
    let chunksEmbedded     = 0
    let embeddingCompleted = chunksAlreadyEmbedded
    if (!chunksAlreadyEmbedded) {
      await client.from('ai_jobs').update({ stage: 'embedding', progress: 5 }).eq('id', jobId)

      const OPENAI_KEY = process.env.OPENAI_API_KEY || ''
      if (OPENAI_KEY) {
        const words: string[] = fullText.split(/\s+/)
        const chunks: string[] = []
        for (let i = 0; i < words.length; i += CHUNK_SIZE - CHUNK_OVERLAP) {
          const chunk = words.slice(i, i + CHUNK_SIZE).join(' ')
          if (chunk.trim().length > 100) chunks.push(chunk)
        }
        if (chunks.length) {
          await client.from('library_chunks').delete().eq('book_id', resourceId)
          for (let i = 0; i < chunks.length; i += 10) {
            const batch = chunks.slice(i, i + 10)
            try {
              const embRes = await fetch('https://api.openai.com/v1/embeddings', {
                method:  'POST',
                headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${OPENAI_KEY}` },
                body:    JSON.stringify({ model: 'text-embedding-3-small', input: batch }),
                signal:  AbortSignal.timeout(20000),
              })
              if (!embRes.ok) {
                console.error(`[research-drop] OpenAI embed ${embRes.status} — skipping remaining chunks`)
                break
              }
              const embData = await embRes.json()
              const rows = batch.map((chunk, j) => ({
                book_id:     resourceId,
                book_title:  bookTitle,
                chunk_index: i + j,
                chunk_text:  chunk,
                embedding:   embData.data[j]?.embedding ?? null,
              }))
              const { error: insErr } = await client.from('library_chunks').insert(rows)
              if (insErr) console.error('[research-drop] chunk insert error:', insErr.message)
              else chunksEmbedded += rows.length
            } catch (e: any) {
              console.error('[research-drop] embed batch error:', e.message)
            }
          }
        }
      }

      await client.from('ai_jobs').update({ progress: 20 }).eq('id', jobId)
      embeddingCompleted = true
    }

    // ── Stage 3: scanning ─────────────────────────────────────────────────
    await client.from('ai_jobs').update({ stage: 'scanning', progress: 25 }).eq('id', jobId)

    // Dynamic cap: cover the whole source up to a hard ceiling of 400 windows
    // (~$8 max Sonnet cost at current rates). Keeps patristic-scan default
    // behavior unchanged via the buildWindows default param.
    const HARD_CAP_WINDOWS = 400
    const STRIDE           = 8000 - 400 // WINDOW_SIZE - WINDOW_OVERLAP
    const idealWindows     = Math.max(1, Math.ceil(fullText.length / STRIDE))
    const maxWindows       = Math.min(idealWindows, HARD_CAP_WINDOWS)
    const { windows, truncated } = buildWindows(fullText, maxWindows)
    const total = windows.length

    let done              = resumeCursor
    let totalInputTokens  = resumeInputTokens
    let totalOutputTokens = resumeOutputTokens
    let totalCostUsd      = resumeCostUsd
    const scanErrors: string[] = resumeScanErrors
    let firstParsed: any  = null
    const collected: any[] = [...resumeCollected]

    for (let i = resumeCursor; i < windows.length; i += SCAN_CONCURRENCY) {
      const batch = windows.slice(i, i + SCAN_CONCURRENCY)

      // Run up to SCAN_CONCURRENCY windows in parallel.
      // Promise.allSettled isolates per-window failures — one bad window
      // does not kill the job.
      const settled = await Promise.allSettled(
        batch.map(w => scanOnce(w, meta))
      )

      // Iterate in input order so `firstParsed` still means "first by window index".
      settled.forEach((outcome, idxInBatch) => {
        const windowIndex = i + idxInBatch
        if (outcome.status === 'fulfilled') {
          const result = outcome.value
          if (result.parsed) {
            if (!firstParsed) firstParsed = result.parsed
            if (Array.isArray(result.parsed.spirit_mentions)) {
              collected.push(...result.parsed.spirit_mentions)
            }
          }
          totalInputTokens  += result.inputTokens
          totalOutputTokens += result.outputTokens
          totalCostUsd      += result.costUsd
        } else {
          const msg = (outcome.reason?.message || String(outcome.reason)).slice(0, 200)
          scanErrors.push(msg)
          console.error(`[research-drop] window ${windowIndex + 1}/${total} failed:`, msg)
        }
      })

      done += batch.length

      // Live flush: progress + tokens + cost so the UI shows real movement
      // and a running stage is observable (fixes the "tokens_used = 0 at 28%" symptom).
      await client.from('ai_jobs').update({
        progress:      25 + Math.round(done / total * 35),
        tokens_used:   totalInputTokens + totalOutputTokens,
        cost_estimate: totalCostUsd,
      }).eq('id', jobId)

      // Budget guard — checkpoint and requeue if we're close to the ceiling
      if (Date.now() - runStartedAt > BUDGET_MS) {
        const cp: ResearchDropCheckpoint = {
          _cursor:              done,
          _partial_collected:   collected,
          _chunks_embedded:     embeddingCompleted,
          _total_input_tokens:  totalInputTokens,
          _total_output_tokens: totalOutputTokens,
          _total_cost_usd:      totalCostUsd,
          _scan_errors:         scanErrors,
          _windows_total:       total,
          _staging_cursor:      0,
          _is_resumption:       true,
        }
        await checkpointAndRequeue(client, jobId, cp)
        console.log(`[research-drop] ${jobId} budget hit at window ${done}/${total} — checkpointed and requeued`)
        return
      }
    }

    // Sanity floor — if more than half the windows failed, surface it
    // so the job ends in `failed` with a useful message instead of silently
    // proceeding to dedup with near-empty input.
    if (scanErrors.length > total / 2) {
      throw new Error(
        `Scanning failed on ${scanErrors.length}/${total} windows. First reason: ${scanErrors[0]}`
      )
    }

    // ── Stage 4: deduping ─────────────────────────────────────────────────
    await client.from('ai_jobs').update({ stage: 'deduping', progress: 62 }).eq('id', jobId)

    // In-memory dedup by normalized name — keep highest-confidence mention per name
    const CONF_ORDER = ['high', 'medium', 'low']
    const rank = (c: string) => CONF_ORDER.indexOf(c ?? 'low')
    const byNorm = new Map<string, any>()
    for (const m of collected) {
      if (!m?.name) continue
      const k = normalizeName(m.name)
      if (!k || GENERIC_BLOCKLIST.has(k)) continue
      const existing = byNorm.get(k)
      if (!existing || rank(m.confidence) < rank(existing.confidence)) {
        byNorm.set(k, m)
      }
    }
    const mentions = Array.from(byNorm.values())

    // ── Stage 5: staging ──────────────────────────────────────────────────
    await client.from('ai_jobs').update({ stage: 'staging', progress: 65 }).eq('id', jobId)

    let enrichSuggestions = 0
    let newCandidates     = 0
    let dupeSkipped       = 0

    for (let stagingIdx = resumeStagingCursor; stagingIdx < mentions.length; stagingIdx++) {
      const mention  = mentions[stagingIdx]
      const nameNorm = normalizeName(mention.name)
      if (!nameNorm) continue

      const inArchive = await isInSupabaseArchive(client, mention.name)

      if (inArchive) {
        // Known spirit — generate enrichment suggestion
        const safe = mention.name.replace(/[%_\\]/g, '\\$&')
        let { data: spiritRow } = await client
          .from('spirits')
          .select('slug,name,description,manifestation,scripture,entry_points,legal_rights,symptoms,companion_spirits')
          .ilike('name', safe)
          .limit(1)
          .maybeSingle()
        // Aka fallback — isInSupabaseArchive may have matched on aka (e.g. Anamalech→Anammelech)
        // but the name lookup above is exact-only. Ensure existing_record_id gets the right slug.
        if (!spiritRow) {
          const { data: akaRow } = await client
            .from('spirits')
            .select('slug,name,description,manifestation,scripture,entry_points,legal_rights,symptoms,companion_spirits')
            .ilike('aka', `%${safe}%`)
            .limit(1)
            .maybeSingle()
          spiritRow = akaRow || null
        }

        // Dedup: skip if we already have a suggestion for this resource + spirit
        const { data: existingSugg } = await client
          .from('library_enrichment_suggestions')
          .select('id')
          .eq('resource_id', resourceId)
          .ilike('spirit_name', safe)
          .maybeSingle()

        if (existingSugg) { dupeSkipped++; continue }

        let proposedFields: Record<string, any> = {}
        let layer2RawOutput: any = null
        if (mention.context) {
          try {
            const extraction = await extractSpiritFromSource({
              targetSpiritName: mention.name,
              existingRecord:   spiritRow || null,
              sourceMetadata: {
                title:         bookTitle,
                author:        resource.author || 'unknown',
                year:          'unknown',
                sourceType:    toLayer2SourceType(resourceSourceType),
                isAdversarial,
              },
              sourceText: mention.context,
            })
            totalInputTokens  += extraction.meta.inputTokens
            totalOutputTokens += extraction.meta.outputTokens
            totalCostUsd      += extraction.meta.costUsd
            proposedFields  = layer2ToProposedFields(extraction.output)
            layer2RawOutput = extraction.output
            console.log(`[research-drop] Layer2 ${mention.name}: ${Object.keys(proposedFields).length} fields, completeness=${extraction.output._meta.extraction_completeness}`)
          } catch (e: any) {
            console.warn('[research-drop] Layer2 extraction error for', mention.name, ':', e.message)
          }
        }

        await client.from('library_enrichment_suggestions').insert({
          resource_id:        resourceId,
          book_title:         bookTitle,
          spirit_name:        mention.name,
          existing_record_id: spiritRow?.slug || '',
          action:             'enrich',
          proposed_fields:    proposedFields,
          layer2_raw:         layer2RawOutput,
          confidence:         confToInt(mention.confidence),
          source_excerpt:     mention.context || '',
          status:             'pending',
          is_adversarial:     isAdversarial,
        })
        enrichSuggestions++

      } else {
        // New spirit — write to spirit_candidates (skip if already staged)
        const { data: existingCand } = await client
          .from('spirit_candidates')
          .select('id')
          .eq('name_normalized', nameNorm)
          .in('status', ['pending', 'approved'])
          .maybeSingle()

        if (existingCand) { dupeSkipped++; continue }

        // Tier 3: word-boundary match — does any word in the candidate name (len >= 4) match
        // a known spirit name exactly? Sets possible_duplicate_of but NOT existing_record_id.
        // Human confirmation required before merge (taxonomy trap: Aesma Daeva != Daeva).
        const candidateWords = mention.name.split(/\s+/).filter((w: string) => w.length >= 4)
        let possibleDupSlug: string | null = null
        let longestWordMatch = 0
        for (const word of candidateWords) {
          const { data: wMatch } = await client
            .from('spirits')
            .select('slug, name')
            .ilike('name', word)
            .limit(1)
            .maybeSingle()
          if (wMatch && (wMatch.name as string).length > longestWordMatch) {
            longestWordMatch = (wMatch.name as string).length
            possibleDupSlug = wMatch.slug as string
          }
        }

        await client.from('spirit_candidates').insert({
          name:            mention.name,
          name_normalized: nameNorm,
          confidence:      mention.confidence || 'medium',
          ai_notes:        mention.context || '',
          source_type:     'book',
          source_id:       resourceId,
          source_name:     bookTitle,
          status:          'pending',
          is_adversarial:  isAdversarial,
          ai_model_used:   MODEL_STANDARD,
          ai_generated_at: new Date().toISOString(),
          possible_duplicate_of:         possibleDupSlug,
          possible_duplicate_confidence: possibleDupSlug ? 3 : null,
        })
        newCandidates++
      }

      // Budget guard in staging stage
      if (Date.now() - runStartedAt > BUDGET_MS) {
        const cp: ResearchDropCheckpoint = {
          _cursor:              done,
          _partial_collected:   collected,
          _chunks_embedded:     embeddingCompleted,
          _total_input_tokens:  totalInputTokens,
          _total_output_tokens: totalOutputTokens,
          _total_cost_usd:      totalCostUsd,
          _scan_errors:         scanErrors,
          _windows_total:       total,
          _staging_cursor:      stagingIdx + 1,
          _is_resumption:       true,
        }
        await checkpointAndRequeue(client, jobId, cp)
        console.log(`[research-drop] ${jobId} budget hit in staging at mention ${stagingIdx + 1}/${mentions.length} — checkpointed and requeued`)
        return
      }
    }

    // ── Stage 6: finalizing ───────────────────────────────────────────────
    await client.from('ai_jobs').update({ stage: 'finalizing', progress: 95 }).eq('id', jobId)

    await client.from('resources').update({
      summary_status:    'complete',
      indexed_at:        new Date().toISOString(),
      source_char_count: fullText.length,
    }).eq('id', resourceId)

    const tokensUsed = totalInputTokens + totalOutputTokens

    await client.from('ai_jobs').update({
      status:        'complete',
      stage:         'complete',
      progress:      100,
      completed_at:  new Date().toISOString(),
      model_used:    MODEL_STANDARD,
      tokens_used:   tokensUsed,
      cost_estimate: totalCostUsd,
      result_json:   {
        chunksEmbedded,
        windowsScanned:   windows.length,
        windowsNeeded:    idealWindows,
        truncated,
        hardCapHit:       idealWindows > HARD_CAP_WINDOWS,
        mentionsFound:    mentions.length,
        enrichSuggestions,
        newCandidates,
        dupeSkipped,
        scanErrors:       scanErrors.length,
        isAdversarial,
        sourceType:       resourceSourceType,
      },
    }).eq('id', jobId)

    console.log(`[research-drop] ${jobId} complete: ${enrichSuggestions} enrich suggestions, ${newCandidates} new candidates, ${chunksEmbedded} chunks embedded`)

  } catch (e: any) {
    const errMsg = (e.message || String(e)).slice(0, 2000)
    console.error(`[research-drop] ${jobId} failed:`, errMsg)

    await client.from('ai_jobs').update({
      status:        'failed',
      error_message: errMsg,
      completed_at:  new Date().toISOString(),
    }).eq('id', jobId).then(undefined, () => {})

    await client.from('resources').update({
      summary_status: 'failed',
      summary_error:  errMsg,
    }).eq('id', resourceId).then(undefined, () => {})
  }
}
