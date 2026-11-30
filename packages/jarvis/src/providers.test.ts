import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createModel } from './providers.ts'

const output = { doing: 'Reading', matters: 'Due today', jarvis: 'The form is due today.' }
const json = JSON.stringify(output)
const signal = () => new AbortController().signal

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new Error('Unexpected network request'))))
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

describe('createModel', () => {
  it('provides an offline result and rejects unknown providers', async () => {
    await expect(createModel('fake').think({}, signal())).resolves.toEqual({
      doing: 'Unknown', matters: 'I don’t know', jarvis: 'Wait for more evidence.',
    })
    expect(fetch).not.toHaveBeenCalled()
    expect(() => createModel('other')).toThrow('Unknown Jarvis model provider')
  })

  it.each([
    {
      provider: 'claude',
      url: 'https://api.anthropic.com/v1/messages',
      header: 'x-api-key',
      key: 'test-key',
      envelope: { stop_reason: 'end_turn', content: [{ type: 'text', text: json }] },
    },
    {
      provider: 'codex',
      url: 'https://api.openai.com/v1/responses',
      header: 'authorization',
      key: 'Bearer test-key',
      envelope: {
        status: 'completed',
        output: [
          { type: 'reasoning' },
          { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: json }] },
        ],
      },
    },
    {
      provider: 'gemini',
      url: 'https://generativelanguage.googleapis.com/v1beta/models/test-model:generateContent',
      header: 'x-goog-api-key',
      key: 'test-key',
      envelope: {
        candidates: [{
          finishReason: 'STOP',
          content: { parts: [{ thought: true, text: 'internal thought' }, { text: json }] },
        }],
      },
    },
  ])('uses explicit credentials and only the brief for $provider', async ({ provider, url, header, key, envelope }) => {
    const prefix = `JARVIS_${provider.toUpperCase()}`
    vi.stubEnv(`${prefix}_API_KEY`, 'test-key')
    vi.stubEnv(`${prefix}_MODEL`, 'test-model')
    vi.mocked(fetch).mockResolvedValueOnce(Response.json(envelope))
    const abortSignal = signal()

    await expect(createModel(provider).think({ activity: 'Reading' }, abortSignal)).resolves.toEqual(output)
    expect(fetch).toHaveBeenCalledTimes(1)
    const [target, options] = vi.mocked(fetch).mock.calls[0]
    expect(target).toBe(url)
    expect(options).toMatchObject({ method: 'POST', redirect: 'error', signal: abortSignal })
    expect(new Headers(options?.headers).get(header)).toBe(key)
    const body = JSON.parse(options?.body as string)
    expect(body).not.toHaveProperty('tools')
    expect(body).not.toHaveProperty('tool_config')
    expect(JSON.stringify(body)).toContain(JSON.stringify(JSON.stringify({ activity: 'Reading' })))
    if (provider === 'codex') expect(body.store).toBe(false)
  })

  it('passes a screenshot as an image and keeps its bytes out of text context', async () => {
    vi.stubEnv('JARVIS_CODEX_API_KEY', 'test-key')
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({
      status: 'completed',
      output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: json }] }],
    }))
    await createModel('codex').think({
      observation: { app: 'Terminal', screenshot: { mediaType: 'image/jpeg', base64: 'ZmFrZQ==' } },
    }, signal())
    const body = JSON.parse(vi.mocked(fetch).mock.calls[0][1]?.body as string)
    expect(body.input[0].content).toEqual([
      { type: 'input_text', text: '{"observation":{"app":"Terminal"}}' },
      { type: 'input_image', image_url: 'data:image/jpeg;base64,ZmFrZQ==', detail: 'low' },
    ])
  })

  it('requires provider-specific opt-in even when other credentials exist', async () => {
    vi.stubEnv('JARVIS_CODEX_API_KEY', '')
    vi.stubEnv('OPENAI_API_KEY', 'ambient-key')
    vi.stubEnv('JARVIS_CLAUDE_API_KEY', 'other-provider-key')
    await expect(createModel('codex').think({}, signal())).rejects.toThrow('JARVIS_CODEX_API_KEY')
    expect(fetch).not.toHaveBeenCalled()
  })

  it.each([
    ['bad json', 'valid JSON'],
    ['[]', 'JSON object'],
    ['{"doing":"Reading","matters":[]}', 'JSON object'],
  ])('rejects invalid model output %s', async (value, error) => {
    vi.stubEnv('JARVIS_CLAUDE_API_KEY', 'test-key')
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({
      stop_reason: 'end_turn', content: [{ type: 'text', text: value }],
    }))
    await expect(createModel('claude').think({}, signal())).rejects.toThrow(error)
  })

  it('rejects incomplete responses and keeps provider error bodies private', async () => {
    vi.stubEnv('JARVIS_CLAUDE_API_KEY', 'test-key')
    vi.mocked(fetch)
      .mockResolvedValueOnce(Response.json({ stop_reason: 'max_tokens', content: [{ type: 'text', text: json }] }))
      .mockResolvedValueOnce(new Response('sensitive error details', { status: 401 }))
    const model = createModel('claude')
    await expect(model.think({}, signal())).rejects.toThrow(/^claude returned an invalid or incomplete response$/)
    await expect(model.think({}, signal())).rejects.toThrow(/^claude request failed \(HTTP 401\)$/)
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('propagates preflight and in-flight aborts', async () => {
    vi.stubEnv('JARVIS_CLAUDE_API_KEY', 'test-key')
    const model = createModel('claude')
    const reason = new Error('Superseded')
    await expect(model.think({}, AbortSignal.abort(reason))).rejects.toBe(reason)
    await expect(createModel('fake').think({}, AbortSignal.abort(reason))).rejects.toBe(reason)
    expect(fetch).not.toHaveBeenCalled()

    const controller = new AbortController()
    vi.mocked(fetch).mockImplementationOnce((_url, options) => new Promise((_resolve, reject) => {
      options?.signal?.addEventListener('abort', () => reject(options.signal?.reason), { once: true })
    }))
    const pending = model.think({}, controller.signal)
    controller.abort(reason)
    await expect(pending).rejects.toBe(reason)
  })
})
