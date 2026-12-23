// Prova as regras de acesso das migrations. Saída diferente de 0 = há buraco.
import { load, as } from './banco.mjs';

const repo = new URL('../..', import.meta.url).pathname;
const db = await load(decodeURIComponent(repo), { quiet: true });
const ANA = '00000000-0000-0000-0000-00000000000a';
const BIA = '00000000-0000-0000-0000-00000000000b';
const ADM = '00000000-0000-0000-0000-0000000000ad';
let falhas = 0;
const check = (nome, ok) => { if (!ok) falhas++; console.log(`${ok ? 'ok  ' : 'FALHA'} ${nome}`); };
const nega = (r) => /row-level security|permission denied|forbidden/.test(r.error ?? '');
const vazio = (r) => !!r.error || r.rows.length === 0;

for (const [id, n] of [[ANA, 'ana'], [BIA, 'bia'], [ADM, 'adm']]) {
  await db.query(`insert into auth.users(id, phone, email) values ($1, $2, $3)`, [id, `+55119000000${n.length}${id.slice(-2)}`, `${n}@example.com`]);
  await db.query(`insert into profiles(id, phone, name, email, username) values ($1,$2,$3,$4,$3)
    on conflict (id) do update set username = excluded.username, email = excluded.email`, [id, `p${n}`, n, `${n}@example.com`]);
}
await db.query(`insert into user_roles(user_id, role) values ($1,'admin')`, [ADM]);
await db.exec(`delete from user_roles where user_id='${ADM}' and role<>'admin'`);
await db.exec(`insert into events(slug,name,start_date,end_date) values ('e','E',now()-interval '1 day',now()+interval '1 day');
  insert into event_participants(event_slug,user_id) values ('e','${ANA}')`);

for (const [role, sub] of [['anon', null], ['authenticated', ANA]]) {
  check(`${role}: get_user_by_phone negado`, nega(await as(db, role, sub, `select * from get_user_by_phone('+5511900000000')`)));
  check(`${role}: get_users_with_details negado`, nega(await as(db, role, sub, `select * from get_users_with_details()`)));
  check(`${role}: get_auth_users_count negado`, nega(await as(db, role, sub, `select get_auth_users_count()`)));
  check(`${role}: increment_event_participant_points negado`, nega(await as(db, role, sub, `select increment_event_participant_points('e','${ANA}',999)`)));
  check(`${role}: não lê telefone/e-mail de outro em profiles`, vazio(await as(db, role, sub, `select phone,email from profiles where id='${BIA}'`)));
  check(`${role}: não lê e-mail na view de votação`, vazio(await as(db, role, sub, `select email from event_participants_voting_status`)));
  check(`${role}: não insere documento`, nega(await as(db, role, sub, `insert into document_history(user_id, idea_preview, full_document, document_length) values ('${BIA}','x','x',1) returning 1`)));
  check(`${role}: não insere aquisição`, nega(await as(db, role, sub, `insert into user_acquisition(user_id) values ('${BIA}') returning 1`)));
  check(`${role}: não altera a view pública de perfis`, nega(await as(db, role, sub, `update public_profiles set name='invasor' where id='${BIA}' returning 1`)));
  check(`${role}: perfil público continua visível`, (await as(db, role, sub, `select name from public_profiles where id='${BIA}'`)).rows?.length === 1);
}
check('usuário não edita os próprios pontos', vazio(await as(db, 'authenticated', ANA, `update event_participants set points=999 where user_id='${ANA}' returning 1`)));
check('usuário não grava cache de compra', nega(await as(db, 'authenticated', ANA, `insert into hotmart_validation_cache(user_id, phone, has_access, expires_at) values ('${ANA}','',true,now()+interval '1 day') returning 1`)));
check('dono lê o próprio telefone', (await as(db, 'authenticated', ANA, `select phone from profiles where id='${ANA}'`)).rows?.length === 1);
check('admin vê relatório de usuários', (await as(db, 'authenticated', ADM, `select * from get_users_with_details()`)).rows?.length === 3);
check('admin vê contagem', !(await as(db, 'authenticated', ADM, `select get_auth_users_count()`)).error);
check('admin vê votação', (await as(db, 'authenticated', ADM, `select email from event_participants_voting_status`)).rows?.length === 1);
check('service_role vê relatório', !(await as(db, 'service_role', null, `select * from get_users_with_details()`)).error);
check('service_role busca por telefone', !(await as(db, 'service_role', null, `select * from get_user_by_phone('+5511900000000')`)).error);

const svc = async (sql) => (await as(db, 'service_role', null, sql)).rows?.[0]?.r;
check('anon não chama register_otp', nega(await as(db, 'anon', null, `select register_otp('+5511900000000','111111')`)));
check('1º envio aceito', await svc(`select register_otp('+5511900000000','111111') r`) === true);
check('2º envio no mesmo minuto recusado', await svc(`select register_otp('+5511900000000','222222') r`) === false);
for (let i = 0; i < 5; i++) await svc(`select consume_otp('+5511900000000','000000') r`);
check('depois de 5 erros o código certo não vale', await svc(`select consume_otp('+5511900000000','111111') r`) === false);
await db.exec(`update otp_codes set created_at = now() - interval '2 minutes'`);
await svc(`select register_otp('+5511900000000','333333') r`);
check('código novo vale uma vez', await svc(`select consume_otp('+5511900000000','333333') r`) === true
  && await svc(`select consume_otp('+5511900000000','333333') r`) === false);

const cota = async (limite) => (await as(db, 'service_role', null, `select * from check_and_increment_prd_usage('${BIA}', ${limite})`)).rows?.[0];
check('1ª geração cabe no limite 1', (await cota(1))?.allowed === true);
check('2ª geração é recusada', (await cota(1))?.allowed === false);
check('usuário não devolve a própria cota', nega(await as(db, 'authenticated', BIA, `select refund_prd_usage('${BIA}')`)));
await as(db, 'service_role', null, `select refund_prd_usage('${BIA}')`);
check('cota devolvida pode ser usada', (await cota(1))?.allowed === true);
await db.exec(`update prd_usage_tracking set usage_date = current_date - 1 where user_id='${BIA}'`);
check('dia novo zera o contador', (await cota(1))?.current_count === 1);

console.log(falhas ? `${falhas} falha(s)` : 'tudo certo');
process.exit(falhas ? 1 : 0);
