import { randomUUID } from 'node:crypto';
import type { RequestHandler } from 'express';
import { runWithContext } from '../config/context.js';

export const CORRELATION_HEADER = 'X-Correlation-Id';
const SAFE = /^[A-Za-z0-9._-]{8,64}$/;

/** Assigns a correlation id to each request (or accepts a well-formed inbound one) and echoes it back. */
export const correlationId: RequestHandler = (req, res, next) => {
  const inbound = req.get(CORRELATION_HEADER);
  const id = inbound && SAFE.test(inbound) ? inbound : randomUUID();
  res.setHeader(CORRELATION_HEADER, id);
  runWithContext({ correlationId: id, ip: req.ip }, () => next());
};
