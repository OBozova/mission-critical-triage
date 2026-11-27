import { AppConfig } from '../config/app-config';
import { ClassificationError } from './classifier';
import { HttpClassifier } from './http-classifier';

const config = { classifierUrl: 'http://classifier.test', classifierTimeoutMs: 50 } as AppConfig;
const input = { title: 'Patient fall', description: 'Patient fell next to bed, conscious.' };

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('HttpClassifier', () => {
  let fetchMock: jest.SpyInstance;
  const classifier = new HttpClassifier(config);

  beforeEach(() => {
    fetchMock = jest.spyOn(globalThis, 'fetch');
  });

  afterEach(() => fetchMock.mockRestore());

  it.each([
    ['Urgent', 'URGENT'],
    ['Normal', 'NORMAL'],
    ['Low', 'LOW'],
    [' urgent ', 'URGENT'],
  ])('maps "%s" to %s', async (label, expected) => {
    fetchMock.mockResolvedValue(jsonResponse({ urgency: label }));
    await expect(classifier.classify(input)).resolves.toBe(expected);
  });

  it('posts only the incident text to /classify', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ urgency: 'Low' }));
    await classifier.classify(input);

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://classifier.test/classify');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({ text: `${input.title}\n\n${input.description}` });
  });

  it.each([500, 503, 429, 400])('throws ClassificationError on HTTP %i', async (status) => {
    fetchMock.mockResolvedValue(jsonResponse({ error: 'nope' }, status));
    await expect(classifier.classify(input)).rejects.toThrow(
      new ClassificationError(`Classifier responded with HTTP ${status}`),
    );
  });

  it.each([
    ['a JSON object', JSON.stringify({ urgency: 'Urgent' })],
    ['a JSON string', JSON.stringify('Urgent')],
    ['plain text', 'Urgent'],
    ['plain text with a newline', 'Urgent\n'],
  ])('accepts the label as %s', async (_encoding, body) => {
    fetchMock.mockResolvedValue(new Response(body, { status: 200 }));
    await expect(classifier.classify(input)).resolves.toBe('URGENT');
  });

  it.each([
    [{ urgency: 'Critical' }],
    [{ level: 'Urgent' }],
    [null],
    [42],
    ['Critical'],
    [['Urgent']],
    [''],
  ])('throws ClassificationError on unexpected payload %j', async (body) => {
    fetchMock.mockResolvedValue(jsonResponse(body));
    await expect(classifier.classify(input)).rejects.toBeInstanceOf(ClassificationError);
  });

  it('throws ClassificationError on an HTML error page with status 200', async () => {
    fetchMock.mockResolvedValue(
      new Response('<html><body>Bad gateway: Urgent maintenance</body></html>', { status: 200 }),
    );
    await expect(classifier.classify(input)).rejects.toThrow('unexpected urgency value');
  });

  it('throws ClassificationError when the network call fails', async () => {
    fetchMock.mockRejectedValue(new TypeError('fetch failed'));
    await expect(classifier.classify(input)).rejects.toThrow('Classifier is unreachable');
  });

  it('aborts and throws ClassificationError when the classifier is too slow', async () => {
    fetchMock.mockImplementation(
      (_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(init.signal?.reason));
        }),
    );
    await expect(classifier.classify(input)).rejects.toThrow('Classifier timed out');
  });
});
