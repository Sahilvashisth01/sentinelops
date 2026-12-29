import express, { type Request, type Response, type Router } from 'express';
import type { ZodType } from 'zod';
import { sendError } from './errorHandler.js';

type Method = 'get' | 'post' | 'put' | 'delete' | 'patch';

export interface RouteDoc {
  method: Method;
  /** OpenAPI path template (`/api/monitors/{id}`). */
  path: string;
  tag: string;
  summary?: string;
  status: number;
  body?: ZodType;
  /** Endpoint needs no authentication. */
  public?: boolean;
  /** Endpoint requires the X-Organization-Id header. */
  tenant?: boolean;
  query?: string[];
  produces?: string;
}

/** Collected route metadata, rendered into the OpenAPI document. */
export const ROUTE_DOCS: RouteDoc[] = [];

interface RouteOptions {
  status?: number;
  summary?: string;
  body?: ZodType;
  public?: boolean;
  tenant?: boolean;
  query?: string[];
  produces?: string;
}

type Handler = (req: Request, res: Response) => Promise<unknown> | unknown;

/**
 * Thin wrapper over an Express router:
 *  - handlers return the response body (serialized as JSON) - no manual `res.json` boilerplate;
 *  - `status: 204` sends an empty body, `status: 201` marks creations;
 *  - a handler that writes the response itself (CSV export, cookies + body) is left alone;
 *  - paths that exist with other methods answer 405 METHOD_NOT_ALLOWED like Spring MVC did;
 *  - every route is recorded for the OpenAPI document.
 */
export class ApiRouter {
  readonly router: Router = express.Router();
  private readonly paths: string[] = [];

  constructor(private readonly tag: string) {}

  get(path: string, handler: Handler, opts: RouteOptions = {}) {
    return this.add('get', path, handler, opts);
  }
  post(path: string, handler: Handler, opts: RouteOptions = {}) {
    return this.add('post', path, handler, opts);
  }
  put(path: string, handler: Handler, opts: RouteOptions = {}) {
    return this.add('put', path, handler, opts);
  }
  delete(path: string, handler: Handler, opts: RouteOptions = {}) {
    return this.add('delete', path, handler, opts);
  }

  private add(method: Method, path: string, handler: Handler, opts: RouteOptions) {
    const status = opts.status ?? 200;
    this.router[method](path, async (req: Request, res: Response) => {
      const result = await handler(req, res);
      if (res.headersSent) return;
      if (status === 204 || result === undefined) {
        res.status(status).end();
        return;
      }
      res.status(status).json(result ?? null);
    });
    if (!this.paths.includes(path)) this.paths.push(path);
    ROUTE_DOCS.push({
      method,
      path: path.replace(/:([A-Za-z0-9_]+)/g, '{$1}'),
      tag: this.tag,
      summary: opts.summary,
      status,
      body: opts.body,
      public: opts.public,
      tenant: opts.tenant,
      query: opts.query,
      produces: opts.produces,
    });
    return this;
  }

  /** Must be called after all routes are registered. */
  build(): Router {
    for (const p of this.paths) {
      this.router.all(p, (req, res) => sendError(req, res, 405, 'METHOD_NOT_ALLOWED', 'Method not allowed'));
    }
    return this.router;
  }
}
