/* eslint-disable @typescript-eslint/no-explicit-any -- clientes do Supabase sem tipos gerados aqui */
// Quem chama a função é o dono do token, nunca o que vem no corpo do pedido.
// `supabase` é um cliente com a chave service_role.
export interface Caller {
  id: string;
  email: string | null;
}

// E-mail de enfeite criado para contas que só têm telefone.
export const isPlaceholderEmail = (email?: string | null) =>
  !email || /@(whatsapp\.auth|temp\.internal)$/i.test(email);

const bearer = (req: Request) => (req.headers.get('Authorization') ?? '').replace(/^Bearer\s+/i, '');

export async function getCaller(req: Request, supabase: any): Promise<Caller | null> {
  const token = bearer(req);
  if (!token) return null;
  const { data, error } = await supabase.auth.getUser(token);
  return error || !data?.user ? null : { id: data.user.id, email: data.user.email ?? null };
}

export async function isAdmin(userId: string, supabase: any): Promise<boolean> {
  const { data, error } = await supabase.rpc('has_role', { _user_id: userId, _role: 'admin' });
  return !error && data === true;
}

// Outra edge function chamando com a chave service_role.
export function isServiceCall(req: Request, serviceKey: string | undefined): boolean {
  return !!serviceKey && bearer(req) === serviceKey;
}

export const deny = (status: 401 | 403 | 429, error: string, cors: Record<string, string>) =>
  new Response(JSON.stringify({ error }), {
    status,
    headers: { ...cors, 'Content-Type': 'application/json' },
  });
