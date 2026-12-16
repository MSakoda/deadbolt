import { existsSync } from 'node:fs';
import { join } from 'node:path';
import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import type { Action } from '@deadbolt/engine';
import { Service, SESSION_TTL } from './service';
import { HttpError, type User } from './types';

const COOKIE = 'deadbolt_session';

export interface AppOptions {
  service: Service;
  /** Shared secret for POST /jobs/run (the external cron). Unset disables the endpoint. */
  jobSecret?: string;
  /** Built web app (apps/web/dist). When set, the server also serves the site, with an SPA fallback. */
  staticDir?: string;
}

function cookieOf(req: FastifyRequest): string | undefined {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === COOKIE) return v.join('=');
  }
  return undefined;
}

export function buildApp({ service, jobSecret, staticDir }: AppOptions): FastifyInstance {
  const app = Fastify({ logger: false });
  const secure = service.baseUrl.startsWith('https');

  app.setErrorHandler((err: unknown, _req, reply) => {
    if (err instanceof HttpError) return reply.code(err.status).send({ error: err.message });
    const e = err as { statusCode?: number; message?: string };
    if (e.statusCode && e.statusCode < 500) return reply.code(e.statusCode).send({ error: e.message });
    console.error(err);
    return reply.code(500).send({ error: 'server error' });
  });

  const auth = async (req: FastifyRequest): Promise<User> => {
    const u = await service.userForSession(cookieOf(req));
    if (!u) throw new HttpError(401, 'sign in required');
    return u;
  };

  type P = { id: string };
  const body = (req: FastifyRequest) => (req.body ?? {}) as Record<string, unknown>;

  app.get('/health', async () => ({ ok: true }));

  app.register(async (app) => {

  // ---- auth ----
  app.post('/auth/request', async (req) => {
    const b = body(req);
    await service.requestLogin(String(b.email ?? ''), typeof b.next === 'string' ? b.next : undefined);
    // Same answer whether or not the address is known.
    return { ok: true };
  });

  app.get('/auth/verify', async (req: FastifyRequest, reply: FastifyReply) => {
    const { token } = req.query as { token?: string };
    let verified: { session: string; next: string };
    try {
      verified = await service.verifyLogin(String(token ?? ''));
    } catch (e) {
      if (!(e instanceof HttpError) || e.status !== 400) throw e;
      // An old or used link should not show a bare error. Signed-in people go straight to the page; others get a fresh-link form.
      const target = await service.linkTarget(String(token ?? ''));
      if (await service.userForSession(cookieOf(req))) return reply.redirect(`${service.baseUrl}${target ?? '/'}`);
      return reply.redirect(`${service.baseUrl}/?expired=1${target ? `&next=${encodeURIComponent(target)}` : ''}`);
    }
    const { session, next } = verified;
    reply.header(
      'set-cookie',
      `${COOKIE}=${session}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_TTL / 1000}${secure ? '; Secure' : ''}`,
    );
    return reply.redirect(`${service.baseUrl}${next}`);
  });

  app.post('/auth/logout', async (req, reply) => {
    await service.logout(cookieOf(req));
    reply.header('set-cookie', `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
    return { ok: true };
  });

  // ---- account ----
  app.get('/me', async (req) => {
    const u = await auth(req);
    return { user: { id: u.id, email: u.email, name: u.name, tz: u.tz }, canHost: await service.canHost(u), isAdmin: service.isAdmin(u), emailNotifications: service.emailNotifications, games: await service.listGames(u.id) };
  });
  app.patch('/me', async (req) => {
    const u = await auth(req);
    const b = body(req);
    let n = u;
    if (b.name !== undefined) n = await service.setName(u.id, String(b.name));
    if (b.tz !== undefined) n = await service.setTimezone(u.id, String(b.tz));
    return { user: { id: n.id, email: n.email, name: n.name, tz: n.tz } };
  });

  // ---- owner: who may host ----
  app.get('/admin/hosts', async (req) => service.listHosts(await auth(req)));
  app.post('/admin/hosts', async (req) => {
    await service.addHost(await auth(req), String(body(req).email ?? ''));
    return { ok: true };
  });
  app.post('/admin/hosts/remove', async (req) => {
    await service.removeHost(await auth(req), String(body(req).email ?? ''));
    return { ok: true };
  });

  // ---- games ----
  app.post('/games', async (req, reply) => {
    const u = await auth(req);
    const b = body(req);
    const g = await service.createGame(u, {
      name: String(b.name ?? ''),
      players: Array.isArray(b.players) ? (b.players as { email: string; charIds?: string[] }[]) : [],
      hostCharIds: Array.isArray(b.hostCharIds) ? (b.hostCharIds as string[]) : undefined,
      survivorsPerPlayer: typeof b.survivorsPerPlayer === 'number' ? b.survivorsPerPlayer : undefined,
      scenarioId: typeof b.scenarioId === 'string' ? b.scenarioId : undefined,
    });
    return reply.code(201).send(await service.view(g.id, u.id));
  });

  app.get('/games/:id', async (req) => {
    const u = await auth(req);
    const since = (req.query as { since?: string }).since;
    return service.view((req.params as P).id, u.id, since === undefined ? undefined : Number(since));
  });

  app.get('/games/:id/legal', async (req) => {
    const u = await auth(req);
    return { actions: await service.legal((req.params as P).id, u.id) };
  });

  app.post('/games/:id/join', async (req) => {
    const u = await auth(req);
    await service.join((req.params as P).id, u.id);
    return service.view((req.params as P).id, u.id);
  });

  app.post('/games/:id/start', async (req) => {
    const u = await auth(req);
    await service.start((req.params as P).id, u.id);
    return service.view((req.params as P).id, u.id);
  });

  app.post('/games/:id/actions', async (req) => {
    const u = await auth(req);
    const b = body(req);
    return service.act((req.params as P).id, u.id, (Array.isArray(b.actions) ? b.actions : [b.action]) as Action[]);
  });

  app.get('/games/:id/chat', async (req) => {
    const u = await auth(req);
    const since = (req.query as { since?: string }).since;
    return service.chat((req.params as P).id, u.id, since === undefined ? 0 : Number(since) || 0);
  });

  app.post('/games/:id/chat', async (req) => {
    const u = await auth(req);
    return { message: await service.postChat((req.params as P).id, u.id, body(req).text) };
  });

  app.post('/games/:id/chat/seen', async (req) => {
    const u = await auth(req);
    await service.chatSeen((req.params as P).id, u.id, Number(body(req).at));
    return { ok: true };
  });

  app.post('/games/:id/seen', async (req) => {
    const u = await auth(req);
    await service.markSeen((req.params as P).id, u.id, Number(body(req).seq));
    return { ok: true };
  });

  // ---- host ----
  app.post('/games/:id/host/skip', async (req) => service.skipTurn((req.params as P).id, (await auth(req)).id));
  app.post('/games/:id/host/nudge', async (req) => {
    await service.nudgeNow((req.params as P).id, (await auth(req)).id);
    return { ok: true };
  });
  app.post('/games/:id/host/handover', async (req) => {
    const b = body(req);
    return service.handover((req.params as P).id, (await auth(req)).id, String(b.charId ?? ''), String(b.to ?? ''));
  });
  app.post('/games/:id/host/cancel', async (req) => service.cancelGame((req.params as P).id, (await auth(req)).id));
  app.post('/games/:id/host/transfer', async (req) =>
    service.transferHost((req.params as P).id, (await auth(req)).id, String(body(req).to ?? '')),
  );
  app.put('/games/:id/host/nudges', async (req) =>
    service.setNudges((req.params as P).id, (await auth(req)).id, body(req).hours as number[]),
  );

  // ---- public replay (the unguessable token is the credential) ----
  app.get('/replay/:token', async (req) => service.replay((req.params as { token: string }).token));

  // ---- cron ----
  app.post('/jobs/run', async (req) => {
    if (!jobSecret || req.headers['x-job-secret'] !== jobSecret) throw new HttpError(403, 'forbidden');
    return service.runJobs();
  });

  }, { prefix: '/api' });

  if (staticDir && existsSync(join(staticDir, 'index.html'))) {
    // Hashed build files never change, so cache them hard; the page itself must always be fresh.
    app.register(fastifyStatic, {
      root: staticDir,
      wildcard: false,
      cacheControl: false,
      setHeaders: (res, path) => {
        res.setHeader('cache-control', path.endsWith('index.html') ? 'no-cache' : /[\\/]assets[\\/]/.test(path) ? 'public, max-age=31536000, immutable' : 'public, max-age=3600');
      },
    });
    // /games/:id and /replay/:token are client routes: any other page-like GET gets the app.
    app.setNotFoundHandler((req, reply) => {
      if (req.method === 'GET' && !req.url.startsWith('/api/') && (req.headers.accept ?? '').includes('text/html')) {
        return reply.header('cache-control', 'no-cache').type('text/html').sendFile('index.html');
      }
      return reply.code(404).send({ error: 'not found' });
    });
  }

  return app;
}
