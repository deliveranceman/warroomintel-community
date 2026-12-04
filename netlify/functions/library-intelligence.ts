import { createClient } from '@supabase/supabase-js'
import { requireAdmin2 } from './_shared/access'
import { MODEL_CHEAP, MODEL_STANDARD, replyText, thinkingParams } from '../lib/models'

const { url: supabaseUrl, serviceRoleKey: supabaseServiceKey } = JSON.parse(process.env.SUPABASE || '{}')
const { token: airtableToken } = JSON.parse(process.env.AIRTABLE || '{}')

const MAX_BOOKS = 20

const AT_TOKEN     = () => airtableToken!
const AT_BASE      = 'appVXEj2DLPBTJTtD'
const AT_TABLE     = 'tblcP4lgVykzOhLi4'
const AT_NAME_FIELD = '⚔ WAR ROOM COMMUNITY — MASTER DEMON DATABASE'

async function fetchExistingSpiritNames(): Promise<{ names: Set<string>; total: number }> {
  const names = new Set<string>()
  let offset: string | undefined
  try {
    do {
      const url = new URL(`https://api.airtable.com/v0/${AT_BASE}/${AT_TABLE}`)
      url.searchParams.set('pageSize', '100')
      url.searchParams.append('fields[]', AT_NAME_FIELD)
      if (offset) url.searchParams.set('offset', offset)
      const res = await fetch(url.toString(), {
        headers: { Authorization: `Bearer ${AT_TOKEN()}` },
        signal: AbortSignal.timeout(12000),
      })
      if (!res.ok) { console.error('[GAP] Airtable error:', res.status); break }
      const data = await res.json()
      for (const r of data.records || []) {
        const n = r.fields[AT_NAME_FIELD]
        if (n && n !== 'Primary Name') names.add(n.toLowerCase().trim())
      }
      offset = data.offset
    } while (offset)
  } catch (e: any) {
    console.error('[GAP] Airtable fetch failed:', e.message)
  }
  return { names, total: names.size }
}

const headers = {
  'Access-Control-Allow-Origin':  '*',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  'Content-Type': 'application/json',
}

function sb() {
  return createClient(supabaseUrl!, supabaseServiceKey!)
}

async function fetchLibraryBooks() {
  const { data, error } = await sb()
    .from('resources')
    .select('id, title, author, extracted_text')
    .eq('topic', 'ministry-library')
    .not('extracted_text', 'is', null)
    .limit(MAX_BOOKS)
  console.log('[LIB-INTEL] Books found:', data?.length ?? 0, error?.message ?? null)
  return data || []
}

function cleanExtractedText(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  return raw
    .replace(/\0/g, ' ')
    .replace(/[^\x09\x0A\x0D\x20-\x7E]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

async function claudeCall(system: string, user: string, opts?: { model?: string; signal?: AbortSignal }): Promise<string> {
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method:  'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': process.env.ANTHROPIC_API_KEY!, 'anthropic-version': '2023-06-01' },
    body:    JSON.stringify({ model: opts?.model ?? MODEL_STANDARD, ...thinkingParams(opts?.model ?? MODEL_STANDARD), max_tokens: 1500, system, messages: [{ role: 'user', content: user }] }),
    signal:  opts?.signal,
  })
  if (!res.ok) throw new Error(`Claude API error: ${res.status}`)
  const data = await res.json()
  return replyText(data)
}

// ─── HANDLER ──────────────────────────────────────────────────────────────────

export default async function handler(req: Request) {
  if (req.method === 'OPTIONS') return new Response('ok', { headers })
  if (req.method !== 'POST')   return new Response('Method not allowed', { status: 405, headers })

  const body = await req.json().catch(() => ({}))
  const { tool, query } = body

  console.log('[LIBRARY-INTEL] tool:', tool, 'query:', query?.slice(0, 80))

  const auth = await requireAdmin2(req)
  if (auth instanceof Response) return auth

  // ── TOOL 1: Spirit Gap Analysis ──────────────────────────────────────────────
  if (tool === 'gap-analysis') {
    console.log('[GAP] Gap analysis — fetching library cache + Airtable names')

    const client = sb()

    // Fetch in parallel: library spirit cache + existing Airtable spirit names
    const [{ data: cached, error: cacheErr }, { data: books }, { names: existingNames, total: spiritCount }] = await Promise.all([
      client.from('library_spirit_cache').select('spirit_name, normalized_name, source, confidence').order('confidence', { ascending: false }).limit(200),
      client.from('resources').select('title').eq('topic', 'ministry-library'),
      fetchExistingSpiritNames(),
    ])

    if (cacheErr) {
      return new Response(JSON.stringify({ error: cacheErr.message }), { status: 500, headers })
    }

    console.log(`[GAP] Library cache: ${cached?.length ?? 0} entries, Airtable: ${spiritCount} spirits`)

    const seen = new Set<string>()
    const gaps = (cached || [])
      .filter(r => {
        const normalizedKey = r.normalized_name?.toLowerCase().trim() ?? ''
        if (seen.has(normalizedKey)) return false
        seen.add(normalizedKey)
        // Filter out spirits already in Airtable — check both spirit_name and normalized_name
        if (existingNames.has(r.spirit_name.toLowerCase().trim())) return false
        if (normalizedKey && existingNames.has(normalizedKey)) return false
        return true
      })
      .map(r => ({
        name:              r.spirit_name,
        description:       'Found in your ministry library',
        source:            r.source,
        suggested_kingdom: 'Unknown',
        confidence:        r.confidence,
      }))

    return new Response(JSON.stringify({
      gaps,
      spiritCount,
      summary:   `Found ${gaps.length} spirits in your library not yet in your database (${spiritCount} spirits already in DB).`,
      bookCount: books?.length || 0,
      bookTitles: (books || []).map((b: any) => b.title),
    }), { status: 200, headers })
  }

  // ── TOOL 2: Content Intelligence Query ───────────────────────────────────────
  if (tool === 'content-query') {
    if (!query?.trim()) return new Response(JSON.stringify({ error: 'query required' }), { status: 400, headers })

    const OPENAI_KEY = process.env.OPENAI_API_KEY || ''
    let libraryText  = ''
    let bookTitles: string[] = []

    // ── Try semantic search first ──────────────────────────────────────────────
    if (OPENAI_KEY) {
      try {
        const embRes = await fetch('https://api.openai.com/v1/embeddings', {
          method:  'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${OPENAI_KEY}` },
          body:    JSON.stringify({ model: 'text-embedding-3-small', input: [query.trim()] }),
          signal:  AbortSignal.timeout(8000),
        })
        if (!embRes.ok) throw new Error(`Embedding API error: ${embRes.status}`)
        const embData = await embRes.json()
        const vector  = embData.data?.[0]?.embedding
        if (!vector) throw new Error('No embedding vector returned')
        const { data: rawChunks } = await sb().rpc('match_library_chunks', {
          query_embedding: vector,
          match_threshold: 0.0,
          match_count:     8,
        })
        const topSimilarity = rawChunks?.[0]?.similarity ?? null
        console.log(`[CONTENT-QUERY] Raw chunks (threshold=0): ${rawChunks?.length ?? 0}, top similarity: ${topSimilarity?.toFixed(3) ?? 'none'}`)
        const chunks = (rawChunks || []).filter((c: any) => (c.similarity ?? 0) >= 0.3)
        console.log(`[CONTENT-QUERY] After threshold 0.3: ${chunks.length} chunks`)
        if (!chunks.length) {
          return new Response(JSON.stringify({
            error: 'No matching library content found for that query — try different keywords',
            chunksReturned: 0,
            topSimilarity,
            embeddingOk: true,
          }), { status: 400, headers })
        }
        libraryText = chunks.map((c: any) => `[From "${c.book_title}" — similarity ${(c.similarity * 100).toFixed(0)}%]:\n${c.chunk_text.slice(0, 1200)}`).join('\n\n---\n\n')
        bookTitles  = Array.from(new Set(chunks.map((c: any) => c.book_title as string)))
        console.log(`[CONTENT-QUERY] Vector search: ${chunks.length} chunks from ${bookTitles.length} books`)
      } catch (e: any) {
        console.log('[CONTENT-QUERY] Vector search failed, using full-text fallback:', e.message)
      }
    }

    // ── Fallback: corpus sample (only if embedding threw) ──────────────────────
    let isPathB = false
    if (!libraryText) {
      const allBooks = await fetchLibraryBooks()
      const books    = allBooks.slice(0, 5)
      if (!books.length) return new Response(JSON.stringify({ error: 'No library content available.' }), { status: 400, headers })
      bookTitles  = books.map((b: any) => `${b.title}${b.author ? ` by ${b.author}` : ''}`)
      libraryText = books.map((b: any) =>
        `[${b.title}${b.author ? ` by ${b.author}` : ''}]:\n${cleanExtractedText(b.extracted_text).slice(0, 1200)}`
      ).join('\n\n---\n\n')
      isPathB = true
    }

    const system  = `You are a ministry content strategist for War Room Intel (warroomintel.com), a spiritual warfare platform for deliverance ministers. The platform has: Intel Archive (demon database), Field Ministry (knowledge base articles), Arsenal (scripture library), Assessment (diagnostic wizard), Training (courses/episodes), Fringe Intelligence (articles), Testimony Wall, Prayer Wall, Body Map, Spirit Network, Spiritual Mapping module. You have access to the admin's internal ministry library. Answer questions about what content exists in the library and how it could be used to build out the platform.`
    const userMsg = `${query.trim()}\n\nLibrary documents:\n${libraryText}`

    const response = await claudeCall(
      system,
      userMsg,
      isPathB ? { model: MODEL_CHEAP, signal: AbortSignal.timeout(18000) } : { signal: AbortSignal.timeout(45000) },
    )

    return new Response(JSON.stringify({ response, bookTitles }), { status: 200, headers })
  }

  return new Response(JSON.stringify({ error: 'Unknown tool. Use gap-analysis or content-query.' }), { status: 400, headers })
}

export const config = { path: '/api/library-intelligence' }
