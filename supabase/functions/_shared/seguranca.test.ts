/* eslint-disable @typescript-eslint/no-explicit-any -- clientes do Supabase sem tipos gerados aqui */
// Executa as edge functions de verdade, com o Supabase trocado por um dublê.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  handler: null as null | ((req: Request) => Promise<Response>),
  client: null as any,
  mail: vi.fn(async () => ({ data: { id: 'm1' } })),
}));
const serve = vi.hoisted(() => (fn: any) => { h.handler = fn; });
vi.mock('https://deno.land/std@0.168.0/http/server.ts', () => ({ serve }));
vi.mock('https://deno.land/std@0.190.0/http/server.ts', () => ({ serve }));
vi.mock('https://esm.sh/@supabase/supabase-js@2.75.0', () => ({ createClient: () => h.client }));
vi.mock('https://esm.sh/@supabase/supabase-js@2.47.14', () => ({ createClient: () => h.client }));
vi.mock('https://deno.land/x/xhr@0.1.0/mod.ts', () => ({}));
vi.mock('https://esm.sh/resend@4.0.0', () => ({ Resend: class { emails = { send: h.mail }; } }));

vi.stubGlobal('Deno', {
  env: { get: (k: string) => (k === 'SUPABASE_SERVICE_ROLE_KEY' ? 'service-key' : 'x') },
  serve,
});

async function load(name: string) {
  vi.resetModules();
  h.handler = null;
  await import(/* @vite-ignore */ `../${name}/index.ts`);
  return h.handler!;
}

const call = (body: unknown, token?: string) =>
  new Request('http://local', {
    method: 'POST',
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    body: JSON.stringify(body),
  });

// Consulta encadeável: registra o que foi gravado e devolve `data`.
function table(log: any[], name: string, data: any = null) {
  const q: any = new Proxy({}, {
    get: (_t, p: string) => {
      if (p === 'then') return (ok: any) => ok({ data, error: null });
      return (...args: any[]) => {
        if (['insert', 'upsert', 'update', 'delete'].includes(p)) log.push([name, p, args[0]]);
        return q;
      };
    },
  });
  return q;
}

const users: Record<string, any> = {
  'jwt-ana': { id: 'ana', email: 'ana@example.com' },
  'jwt-admin': { id: 'admin', email: 'admin@example.com' },
};
let writes: any[];
let admin: any;

beforeEach(() => {
  writes = [];
  h.mail.mockClear();
  admin = {
    getUserById: vi.fn(async () => ({ data: { user: { id: 'ana', email: 'ana@example.com' } } })),
    updateUserById: vi.fn(async () => ({ data: {}, error: null })),
    createUser: vi.fn(),
    generateLink: vi.fn(async () => ({ data: { properties: { hashed_token: 't' } }, error: null })),
  };
  h.client = {
    from: (name: string) => table(writes, name, name === 'events' ? { start_date: '2000-01-01', end_date: '2999-01-01' } : null),
    rpc: vi.fn(async (fn: string, args: any) => {
      if (fn === 'has_role') return { data: args._user_id === 'admin', error: null };
      if (fn === 'consume_otp') return { data: true, error: null };
      if (fn === 'get_user_by_phone') return { data: [{ id: 'ana' }], error: null };
      return { data: false, error: null };
    }),
    auth: {
      admin,
      getUser: async (t: string) => (users[t] ? { data: { user: users[t] }, error: null } : { data: { user: null }, error: new Error('x') }),
      verifyOtp: async () => ({ data: { session: { access_token: 'a', refresh_token: 'r', user: { id: 'ana' } } }, error: null }),
    },
    functions: { invoke: vi.fn(async () => ({ data: {}, error: null })) },
  };
});

describe('login por WhatsApp', () => {
  const body = { phone: '+5511900000000', code: '123456', email: 'vitima@example.com', name: 'Ana' };

  it('usa o e-mail da conta achada pelo telefone, não o do corpo', async () => {
    const res = await (await load('verify-whatsapp-otp'))(call(body));
    expect(res.status).toBe(200);
    expect(admin.updateUserById.mock.calls[0][1]).not.toHaveProperty('email');
    expect(admin.generateLink).toHaveBeenCalledWith({ type: 'magiclink', email: 'ana@example.com' });
  });

  it('para se atualizar o usuário falhar', async () => {
    admin.updateUserById.mockResolvedValue({ error: new Error('x') });
    const res = await (await load('verify-whatsapp-otp'))(call(body));
    expect(res.status).toBe(500);
    expect(admin.generateLink).not.toHaveBeenCalled();
  });

  it('envio em excesso recebe 429', async () => {
    const res = await (await load('send-whatsapp-otp'))(call({ phone: '+5511900000000' }));
    expect(res.status).toBe(429);
  });
});

describe('identidade vem do token', () => {
  it.each(['send-document-email', 'validate-hotmart-access', 'send-notification',
    'register-event-participant', 'track-acquisition', 'recategorize-all-prds'])(
    '%s recusa quem não fez login', async (fn) => {
      const res = await (await load(fn))(call(
        { user_id: 'ana', userEmail: 'x@example.com', email: 'x@example.com', document: 'd', type: 't', title: 't', body: 'b', event_slug: 'e', utm_params: {} },
        'chave-publica'));
      expect(res.status).toBe(401);
      expect(writes).toEqual([]);
      expect(h.mail).not.toHaveBeenCalled();
    });

  it.each(['send-notification', 'recategorize-all-prds'])('%s exige admin', async (fn) => {
    const res = await (await load(fn))(call({ user_id: 'x', type: 't', title: 't', body: 'b' }, 'jwt-ana'));
    expect(res.status).toBe(403);
  });

  it('e-mail do documento vai só para quem chamou', async () => {
    await (await load('send-document-email'))(call({ document: 'd', userEmail: 'outra@example.com' }, 'jwt-ana'));
    expect((h.mail.mock.calls[0] as any)[0].to).toEqual(['ana@example.com']);
  });

  it('usuário não valida compra de outro e-mail', async () => {
    const res = await (await load('validate-hotmart-access'))(call({ email: 'comprador@example.com' }, 'jwt-ana'));
    expect(res.status).toBe(403);
    expect(writes).toEqual([]);
  });

  it.each([
    ['register-event-participant', { event_slug: 'e', user_id: 'outra' }, 'event_participants'],
    ['track-acquisition', { utm_params: { utm_source: 's' }, user_id: 'outra' }, 'user_acquisition'],
  ])('%s grava no usuário do token', async (fn, body, tableName) => {
    await (await load(fn as string))(call(body, 'jwt-ana'));
    expect(writes.find((w) => w[0] === tableName)[2].user_id).toBe('ana');
  });
});

describe('generate-prd', () => {
  const idea = { idea: 'um aplicativo de receitas para a família' };
  const openai = vi.fn();
  let allowed: boolean;

  beforeEach(() => {
    allowed = true;
    openai.mockReset().mockResolvedValue(new Response('{"choices":[{"message":{"content":"# PRD"}}]}'));
    vi.stubGlobal('fetch', openai);
    h.client.rpc = vi.fn(async (fn: string) => {
      if (fn === 'get_prd_limit') return { data: 1, error: null };
      if (fn === 'check_and_increment_prd_usage') return { data: [{ allowed, current_count: 1 }], error: null };
      return { data: false, error: null };
    });
  });

  const charges = () => h.client.rpc.mock.calls.filter((c: any[]) => c[0] === 'check_and_increment_prd_usage');

  it('recusa quem não fez login, sem chamar a IA', async () => {
    const res = await (await load('generate-prd'))(call(idea, 'chave-publica'));
    expect(res.status).toBe(401);
    expect(openai).not.toHaveBeenCalled();
  });

  it('sem cota não chama a IA', async () => {
    allowed = false;
    const res = await (await load('generate-prd'))(call(idea, 'jwt-ana'));
    expect(res.status).toBe(429);
    expect(openai).not.toHaveBeenCalled();
  });

  it('cobra uma vez, do usuário do token, antes da IA', async () => {
    const res = await (await load('generate-prd'))(call(idea, 'jwt-ana'));
    expect(res.status).toBe(200);
    expect(charges()).toEqual([['check_and_increment_prd_usage', { p_user_id: 'ana', p_daily_limit: 1 }]]);
    const order = h.client.rpc.mock.invocationCallOrder[h.client.rpc.mock.calls.findIndex((c: any[]) => c[0] === 'check_and_increment_prd_usage')];
    expect(order).toBeLessThan(openai.mock.invocationCallOrder[0]);
  });

  it('devolve a cota se a IA falhar', async () => {
    openai.mockResolvedValue(new Response('x', { status: 500 }));
    const res = await (await load('generate-prd'))(call(idea, 'jwt-ana'));
    expect(res.status).toBe(500);
    expect(h.client.rpc).toHaveBeenCalledWith('refund_prd_usage', { p_user_id: 'ana' });
  });
});
