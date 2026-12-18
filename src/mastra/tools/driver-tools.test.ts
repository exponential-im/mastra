import { describe, it, expect, vi, beforeEach } from 'vitest';

const authenticatedTrpcCall = vi.fn();
vi.mock('../utils/authenticated-fetch.js', () => ({
  authenticatedTrpcCall: (...args: unknown[]) => authenticatedTrpcCall(...args),
}));

const { answerDriverQuestionTool } = await import('./driver-tools.js');

const ctx = {
  requestContext: { get: (k: string) => ({ authToken: 'user-jwt', userId: 'user_1' } as Record<string, string>)[k] },
};

describe('answer-driver-question', () => {
  beforeEach(() => authenticatedTrpcCall.mockReset());

  it('calls projectDriver.answerQuestion as the user and says the answer applies now when a check started', async () => {
    authenticatedTrpcCall.mockResolvedValue({ data: { number: 14, status: 'ANSWERED', checkStarted: true } });
    const out = await answerDriverQuestionTool.execute!({ number: 14, answer: 'yes' }, ctx as never);
    expect(authenticatedTrpcCall).toHaveBeenCalledWith(
      'projectDriver.answerQuestion',
      { number: 14, answer: 'yes' },
      expect.objectContaining({ authToken: 'user-jwt', userId: 'user_1' }),
    );
    expect(out).toMatchObject({ status: 'ANSWERED', checkStarted: true });
    expect((out as { message: string }).message).toMatch(/applying it now/);
  });

  it('says the answer applies at the next check when no check started', async () => {
    authenticatedTrpcCall.mockResolvedValue({ data: { number: 3, status: 'ANSWERED', checkStarted: false } });
    const out = await answerDriverQuestionTool.execute!({ number: 3, answer: 'use March' }, ctx as never);
    expect((out as { message: string }).message).toMatch(/next check/);
  });

  it('reports a parked question', async () => {
    authenticatedTrpcCall.mockResolvedValue({ data: { number: 7, status: 'PARKED', checkStarted: true } });
    const out = await answerDriverQuestionTool.execute!({ number: 7, answer: 'park' }, ctx as never);
    expect((out as { message: string }).message).toBe('Q7 is parked.');
  });
});
