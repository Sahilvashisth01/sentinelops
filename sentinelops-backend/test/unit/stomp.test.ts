import { describe, expect, it } from 'vitest';
import { negotiateHeartbeat, parseFrames, serializeFrame, StompProtocolError } from '../../src/realtime/stompFrames.js';
import { compareEventIds, EVENT_ID_RE, parseDestination, TOPIC_EVENTS } from '../../src/realtime/topics.js';

const ORG = '0b9d5c1e-1111-4222-8333-444455556666';

describe('STOMP frame codec', () => {
  it('parses a CONNECT frame without unescaping headers (STOMP 1.2 rule)', () => {
    const { frames } = parseFrames('CONNECT\naccept-version:1.2\nAuthorization:Bearer a\\cb\nheart-beat:10000,10000\n\n\0');
    expect(frames).toHaveLength(1);
    expect(frames[0]!.command).toBe('CONNECT');
    expect(frames[0]!.headers.Authorization).toBe('Bearer a\\cb');
    expect(frames[0]!.headers['heart-beat']).toBe('10000,10000');
  });

  it('unescapes headers of other frames and keeps the first of repeated headers', () => {
    const { frames } = parseFrames('SUBSCRIBE\nid:a\\cb\\nc\\\\d\nid:second\ndestination:/topic/x\n\n\0');
    expect(frames[0]!.headers.id).toBe('a:b\nc\\d');
  });

  it('rejects undefined escape sequences', () => {
    expect(() => parseFrames('SUBSCRIBE\nid:a\\tb\n\n\0')).toThrow(StompProtocolError);
  });

  it('handles CRLF line endings, several frames per message and heart-beat EOLs', () => {
    const { frames, heartbeats } = parseFrames('\n\r\nSEND\r\ndestination:/a\r\n\r\nhi\0\nDISCONNECT\nreceipt:7\n\n\0\n');
    expect(heartbeats).toBeGreaterThanOrEqual(2);
    expect(frames.map((f) => f.command)).toEqual(['SEND', 'DISCONNECT']);
    expect(frames[0]!.body).toBe('hi');
    expect(frames[1]!.headers.receipt).toBe('7');
  });

  it('honours content-length so bodies may contain NUL', () => {
    const body = 'a\0b';
    const { frames } = parseFrames(`SEND\ndestination:/a\ncontent-length:${Buffer.byteLength(body)}\n\n${body}\0`);
    expect(frames[0]!.body).toBe(body);
  });

  it('rejects a frame without terminator', () => {
    expect(() => parseFrames('SUBSCRIBE\nid:1\n\nbody')).toThrow(StompProtocolError);
  });

  it('serializes MESSAGE frames with escaped headers and a byte content-length', () => {
    const raw = serializeFrame('MESSAGE', { destination: '/topic/a:b', 'message-id': '1' }, '{"é":1}');
    expect(raw).toContain('destination:/topic/a\\cb\n');
    expect(raw).toContain(`content-length:${Buffer.byteLength('{"é":1}')}\n`);
    expect(raw.endsWith('\0')).toBe(true);
    const back = parseFrames(raw).frames[0]!;
    expect(back.headers.destination).toBe('/topic/a:b');
    expect(back.body).toBe('{"é":1}');
  });

  it('negotiates heart-beats as the STOMP spec describes', () => {
    expect(negotiateHeartbeat('10000,10000', 10000, 10000)).toEqual([10000, 10000]);
    expect(negotiateHeartbeat('0,0', 10000, 10000)).toEqual([0, 0]);
    expect(negotiateHeartbeat('4000,20000', 10000, 10000)).toEqual([20000, 10000]);
    expect(negotiateHeartbeat(undefined, 10000, 10000)).toEqual([0, 0]);
  });
});

describe('realtime destinations', () => {
  it('accepts the Java-compatible organization topic', () => {
    const d = parseDestination(`/topic/org.${ORG.toUpperCase()}`);
    expect(d).toEqual({ orgId: ORG, events: null });
  });

  it('accepts typed sub-topics with their event sets', () => {
    for (const [topic, events] of Object.entries(TOPIC_EVENTS)) {
      const d = parseDestination(`/topic/org.${ORG}.${topic}`);
      expect([...(d?.events ?? [])].sort()).toEqual([...events].sort());
    }
  });

  it('rejects everything else', () => {
    for (const bad of [
      undefined,
      '',
      '/topic/org.not-a-uuid',
      `/topic/org.${ORG}.secrets`,
      `/queue/org.${ORG}`,
      `/topic/org.${ORG}/../x`,
      `/topic/org.${ORG}.monitors.extra`,
      '/topic/org.*',
      '/topic/#',
    ]) {
      expect(parseDestination(bad), String(bad)).toBeNull();
    }
  });

  it('orders stream ids numerically, not lexically', () => {
    expect(compareEventIds('10-0', '9-5')).toBeGreaterThan(0);
    expect(compareEventIds('9-10', '9-9')).toBeGreaterThan(0);
    expect(compareEventIds('5-1', '5-1')).toBe(0);
    expect(compareEventIds('1700000000000-0', '1700000000001-0')).toBeLessThan(0);
    expect(EVENT_ID_RE.test('1700000000000-3')).toBe(true);
    expect(EVENT_ID_RE.test('0-0; DROP')).toBe(false);
  });
});
