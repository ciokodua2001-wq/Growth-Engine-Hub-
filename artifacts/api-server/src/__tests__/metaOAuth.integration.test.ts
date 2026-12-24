import express from 'express';
import { randomUUID } from 'node:crypto';
import { it, expect, vi } from 'vitest';
import request from 'supertest';
import { eq } from 'drizzle-orm';
import { db, usersTable, projectsTable, metaConnectionsTable } from '@workspace/db';
vi.mock('../lib/supabaseAuth.js', () => ({ getAuth: (req: express.Request) => ({userId: req.header('x-user')}) }));

it('binds OAuth to the project owner once, verifies identity and disconnects independently', async () => {
  const id = randomUUID();
  vi.stubEnv('META_APP_ID','12345'); vi.stubEnv('META_APP_SECRET','test'); vi.stubEnv('SESSION_SECRET',randomUUID());
  vi.stubEnv('META_REDIRECT_URI','https://dev.example/api/auth/meta/callback');
  const app = express();
  app.use((req, _res, next) => { Object.assign(req,{log: {info:vi.fn(),warn:vi.fn(),error:vi.fn()}}); next(); });
  app.use((await import('../routes/auth-meta.js')).default, (await import('../routes/content.js')).default);
  const graph = vi.fn(async (url: string | URL) => {
    const path = new URL(url).pathname;
    if (path.endsWith('/access_token')) return Response.json({access_token:'test-user-token'});
    if (path.endsWith('/me/accounts')) return Response.json({data:[{id:'111',name:'Test Page',access_token:'test-page-token'}]});
    if (path.endsWith('/me')) return Response.json({id:'111'});
    if (path.endsWith('/111')) return Response.json({instagram_business_account:{id:'222',username:'testaccount'}});
    throw new Error('Unexpected external call');
  });
  vi.stubGlobal('fetch',graph);
  try {
    await db.insert(usersTable).values({id,email:`${id}@invalid.test`,plan:'starter',subscriptionStatus:'active'});
    const [project] = await db.insert(projectsTable).values({name:'Meta test',ownerId:id,plan:'starter',status:'active'}).returning();
    const status = `/projects/${project.id}/meta-connection`;
    for (const platform of ['facebook','instagram']) {
      const start = await request(app).get(`/auth/meta/start?projectId=${project.id}&platform=${platform}`).set('x-user',id).expect(302);
      const url = new URL(start.headers.location);
      expect(url.hostname).toBe('www.facebook.com');
      expect(url.searchParams.get('redirect_uri')).toBe('https://dev.example/api/auth/meta/callback');
      const callback = `/auth/meta/callback?code=test&state=${url.searchParams.get('state')}`;
      const wrong = await request(app).get(callback).set('x-user','other');
      expect(wrong.headers.location).toContain('user_mismatch');
      const ok = await request(app).get(callback).set('x-user',id);
      expect(ok.headers.location).toContain('meta_result=connected');
      const replay = await request(app).get(callback).set('x-user',id);
      expect(replay.headers.location).toContain('meta_result=failed');
    }
    const [saved] = await db.select().from(metaConnectionsTable).where(eq(metaConnectionsTable.projectId,project.id));
    expect(saved.pageAccessToken).not.toContain('test-page-token');
    const both = await request(app).get(status).set('x-user',id).expect(200);
    expect(both.body).toMatchObject({facebookConnected:true,instagramName:'testaccount'});
    expect(both.text).not.toContain('token');
    await request(app).delete(status+'?platform=facebook').set('x-user',id).expect(204);
    const ig = await request(app).get(status).set('x-user',id).expect(200);
    expect(ig.body).toMatchObject({facebookConnected:false,instagramAccountId:'222'});
    await request(app).delete(status+'?platform=instagram').set('x-user',id).expect(204);
    expect((await request(app).get(status).set('x-user',id)).body.connected).toBe(false);
  } finally {
    vi.unstubAllGlobals(); vi.unstubAllEnvs();
    await db.delete(projectsTable).where(eq(projectsTable.ownerId,id));
    await db.delete(usersTable).where(eq(usersTable.id,id));
  }
},15000);
