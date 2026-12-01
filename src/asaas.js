// Pagamento do Premium pelo Asaas (assinatura mensal ou anual).
//
// Como funciona:
//   1. A pessoa clica em "Assinar" e informa o CPF (ou CNPJ). O documento vai direto pro Asaas, pra criar o
//      cliente lá. O Lembra Aí NÃO guarda o CPF: guarda só o código do cliente e da assinatura no Asaas.
//   2. O pagamento acontece no próprio Lembra Aí (checkout próprio):
//      - Pix: a assinatura é criada no Asaas e o QR Code + copia e cola aparecem na tela; ela confere sozinha até cair.
//      - Cartão: os dados vão direto pro Asaas (nada é gravado aqui), a cobrança é feita na hora e as renovações
//        caem no mesmo cartão automaticamente.
//   3. Quando o pagamento entra, o Asaas avisa no webhook (/webhook/asaas) e o Premium liga sozinho até o fim
//      do período (+3 dias de folga pra renovação). Estorno ou chargeback desliga.
//   4. Cancelar a assinatura para as próximas cobranças; o Premium vale até o fim do que já foi pago.
//
// Variáveis: ASAAS_API_KEY, ASAAS_AMBIENTE (sandbox | producao), ASAAS_WEBHOOK_TOKEN.
import { timingSafeEqual } from 'node:crypto';
import { supabase } from './supabase.js';
import { abrirConta, decifrar, ctx } from './cripto.js';
import { PRECOS } from './planos.js';

const CHAVE = process.env.ASAAS_API_KEY?.trim() || '';
const AMBIENTE = String(process.env.ASAAS_AMBIENTE || (CHAVE.startsWith('$aact_prod_') ? 'producao' : 'sandbox')).trim().toLowerCase();
const PRODUCAO = ['producao', 'produção', 'production', 'prod'].includes(AMBIENTE);
const URL_API = process.env.ASAAS_API_URL?.trim() || (PRODUCAO ? 'https://api.asaas.com/v3' : 'https://api-sandbox.asaas.com/v3'); // ASAAS_API_URL só pra teste
const TOKEN_WEBHOOK = process.env.ASAAS_WEBHOOK_TOKEN?.trim() || '';

export const asaasLigado = Boolean(CHAVE);
export const ambienteAsaas = PRODUCAO ? 'producao' : 'sandbox';

const FOLGA_DIAS = 3; // depois do fim do período, o Premium segura mais 3 dias esperando a renovação cair
const CICLO = { mensal: 'MONTHLY', anual: 'YEARLY' };

// ---------- chamada à API ----------
async function chamar(metodo, caminho, corpo) {
  const r = await fetch(URL_API + caminho, {
    method: metodo,
    headers: { access_token: CHAVE, 'Content-Type': 'application/json', 'User-Agent': 'LembraAi/1.0 (Node.js)' },
    body: corpo ? JSON.stringify(corpo) : undefined,
  });
  const texto = await r.text();
  let j = null;
  try { j = texto ? JSON.parse(texto) : null; } catch { /* resposta sem JSON */ }
  if (!r.ok) {
    const msg = j?.errors?.map((e) => e.description).join(' ') || `Asaas respondeu ${r.status}`;
    throw Object.assign(new Error(msg), { status: r.status === 400 ? 400 : 502, asaas: true });
  }
  return j;
}

// ---------- CPF / CNPJ ----------
function digitoOk(nums, pesos) {
  const soma = pesos.reduce((s, p, i) => s + Number(nums[i]) * p, 0);
  const resto = soma % 11;
  return resto < 2 ? 0 : 11 - resto;
}
export function documentoValido(doc) {
  const d = String(doc || '').replace(/\D/g, '');
  if (d.length === 11) {
    if (/^(\d)\1{10}$/.test(d)) return null;
    const d1 = digitoOk(d, [10, 9, 8, 7, 6, 5, 4, 3, 2]);
    const d2 = digitoOk(d, [11, 10, 9, 8, 7, 6, 5, 4, 3, 2]);
    return Number(d[9]) === d1 && Number(d[10]) === d2 ? d : null;
  }
  if (d.length === 14) {
    if (/^(\d)\1{13}$/.test(d)) return null;
    const d1 = digitoOk(d, [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]);
    const d2 = digitoOk(d, [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]);
    return Number(d[12]) === d1 && Number(d[13]) === d2 ? d : null;
  }
  return null;
}

// ---------- datas ----------
const hojeBR = () => new Date(Date.now() - 3 * 3600_000).toISOString().slice(0, 10);
function somarPeriodo(dataISO, periodo) {
  const [a, m, d] = dataISO.slice(0, 10).split('-').map(Number);
  const dt = new Date(Date.UTC(periodo === 'anual' ? a + 1 : a, periodo === 'anual' ? m - 1 : m, d, 23, 59, 59));
  // 31/01 + 1 mês não pode virar 03/03: segura no último dia do mês
  if (periodo !== 'anual' && dt.getUTCDate() !== d) dt.setUTCDate(0);
  return new Date(dt.getTime() + 3 * 3600_000); // 23:59:59 no horário de Brasília
}

// ---------- assinatura ----------
const COLUNAS = 'id, nome, email, plano, premium_ate, telefone_jid, telefone_verificado_em, asaas_cliente_id, asaas_assinatura_id, assinatura_periodo, assinatura_status';

async function lerConta(id) {
  const { data, error } = await supabase.from('contas').select(COLUNAS).eq('id', id).maybeSingle();
  if (error) throw error;
  return abrirConta(data);
}

// Fatura em aberto da assinatura (pra quem fechou a aba sem pagar).
// Usa a lista de cobranças da própria assinatura e filtra aqui: funciona igual no sandbox e na produção.
async function faturaAberta(assinaturaId) {
  const j = await chamar('GET', `/subscriptions/${encodeURIComponent(assinaturaId)}/payments?limit=20`);
  const abertas = (j?.data || []).filter((p) => ['PENDING', 'OVERDUE', 'AWAITING_RISK_ANALYSIS'].includes(p.status) && !p.deleted);
  abertas.sort((x, y) => String(x.dueDate).localeCompare(String(y.dueDate)));
  return abertas[0] ? { id: abertas[0].id, url: abertas[0].invoiceUrl, vencimento: abertas[0].dueDate, valor: abertas[0].value, forma: abertas[0].billingType } : null;
}

// Situação pro painel
// Conferência direta no Asaas: se algum pagamento da assinatura já foi pago e o webhook não chegou
// (webhook desligado, token errado, fila pausada), libera do mesmo jeito. Roda quando a pessoa abre o painel.
async function conferirPagamentos(c) {
  const j = await chamar('GET', `/subscriptions/${encodeURIComponent(c.asaas_assinatura_id)}/payments?limit=20`);
  const pagos = (j?.data || []).filter((p) => ['CONFIRMED', 'RECEIVED', 'RECEIVED_IN_CASH'].includes(p.status) && !p.deleted);
  if (!pagos.length) return false;
  const { data: ja } = await supabase.from('asaas_pagamentos').select('id').in('id', pagos.map((p) => p.id));
  const conhecidos = new Set((ja || []).map((x) => x.id));
  let mudou = false;
  for (const p of pagos) {
    if (conhecidos.has(p.id)) continue;
    console.log(`Asaas: pagamento ${p.id} pago sem webhook; liberando pela conferência`);
    await tratarEvento({ event: 'PAYMENT_RECEIVED', payment: { ...p, subscription: p.subscription || c.asaas_assinatura_id } }, aposMudanca);
    mudou = true;
  }
  return mudou;
}

export async function situacaoAssinatura(contaId) {
  let c = await lerConta(contaId);
  if (asaasLigado && c?.asaas_assinatura_id && c.assinatura_status === 'aguardando') {
    const mudou = await conferirPagamentos(c).catch((e) => { console.error('Asaas: conferência de pagamentos:', e.message); return false; });
    if (mudou) c = await lerConta(contaId);
  }
  const base = { pagamento_online: asaasLigado, ativa: false };
  if (!c?.asaas_assinatura_id || !['ativa', 'aguardando'].includes(c.assinatura_status)) return base;
  let fatura = null;
  if (asaasLigado) fatura = await faturaAberta(c.asaas_assinatura_id).catch((e) => { console.error('Asaas: não deu pra buscar a fatura em aberto:', e.message); return null; });
  return { ...base, ativa: true, status: c.assinatura_status, periodo: c.assinatura_periodo, fatura };
}

// ---------- checkout próprio (Pix e cartão sem sair do Lembra Aí) ----------
const PAGOS = ['CONFIRMED', 'RECEIVED', 'RECEIVED_IN_CASH'];
const ABERTOS = ['PENDING', 'OVERDUE', 'AWAITING_RISK_ANALYSIS'];
const erro = (msg, status = 400, extra = {}) => Object.assign(new Error(msg), { status, ...extra });
const so = (v) => String(v ?? '').replace(/\D/g, '');

async function pagamentosDa(assinaturaId) {
  const j = await chamar('GET', `/subscriptions/${encodeURIComponent(assinaturaId)}/payments?limit=20`);
  return (j?.data || []).filter((p) => !p.deleted);
}
async function primeiroAberto(assinaturaId) {
  const abertos = (await pagamentosDa(assinaturaId)).filter((p) => ABERTOS.includes(p.status));
  abertos.sort((x, y) => String(x.dueDate).localeCompare(String(y.dueDate)));
  return abertos[0] || null;
}

async function qrPix(pagamento) {
  const q = await chamar('GET', `/payments/${encodeURIComponent(pagamento.id)}/pixQrCode`);
  if (!q?.payload) throw erro('O Asaas não devolveu o QR Code do Pix. Tente de novo em instantes.', 502);
  return { pagamento: pagamento.id, imagem: q.encodedImage, codigo: q.payload, expira: q.expirationDate || null, valor: pagamento.value };
}

function luhn(n) {
  let soma = 0;
  for (let i = 0; i < n.length; i++) {
    let d = Number(n[n.length - 1 - i]);
    if (i % 2) { d *= 2; if (d > 9) d -= 9; }
    soma += d;
  }
  return soma % 10 === 0;
}
function telefoneDaConta(c) {
  if (!c?.telefone_verificado_em || !c.telefone_jid) return '';
  return so(String(c.telefone_jid).split('@')[0]).replace(/^55(?=\d{10,11}$)/, '');
}
// Confere os dados do cartão antes de mandar pro Asaas. Nada disso é gravado nem vai pro log.
function lerCartao(cartao = {}, titular = {}, c, ip) {
  const numero = so(cartao.numero);
  if (numero.length < 13 || numero.length > 19 || !luhn(numero)) throw erro('Número do cartão inválido. Confira os dígitos.', 400, { campo: 'numero' });
  const nome = String(cartao.nome || '').trim().replace(/\s+/g, ' ').slice(0, 80);
  if (nome.length < 3) throw erro('Digite o nome como está impresso no cartão.', 400, { campo: 'nome' });
  const [mm, aa] = String(cartao.validade || '').split('/').map(so);
  const mes = Number(mm), ano = aa?.length === 2 ? 2000 + Number(aa) : Number(aa);
  if (!(mes >= 1 && mes <= 12) || !(ano >= 2000)) throw erro('Validade inválida. Use mês/ano, tipo 08/29.', 400, { campo: 'validade' });
  if (new Date(Date.UTC(ano, mes, 1)) <= new Date()) throw erro('Esse cartão está vencido.', 400, { campo: 'validade' });
  const cvv = so(cartao.cvv);
  if (!/^\d{3,4}$/.test(cvv)) throw erro('CVV inválido: são os 3 ou 4 números atrás do cartão.', 400, { campo: 'cvv' });
  const doc = documentoValido(titular.documento);
  if (!doc) throw erro('CPF ou CNPJ do titular inválido.', 400, { campo: 'documento' });
  const cep = so(titular.cep);
  if (cep.length !== 8) throw erro('CEP inválido.', 400, { campo: 'cep' });
  const numeroCasa = String(titular.numero || '').trim().slice(0, 10);
  if (!numeroCasa) throw erro('Digite o número do endereço (ou "S/N").', 400, { campo: 'numeroCasa' });
  const fone = so(titular.telefone).replace(/^55(?=\d{10,11}$)/, '') || telefoneDaConta(c);
  if (fone.length < 10 || fone.length > 11) throw erro('Digite um celular com DDD.', 400, { campo: 'telefone', pedirTelefone: true });
  return {
    documento: doc,
    creditCard: { holderName: nome, number: numero, expiryMonth: String(mes).padStart(2, '0'), expiryYear: String(ano), ccv: cvv },
    creditCardHolderInfo: { name: nome, email: c.email, cpfCnpj: doc, postalCode: cep, addressNumber: numeroCasa, phone: fone, mobilePhone: fone },
    remoteIp: ip, // IP de quem está pagando (o Asaas usa na análise antifraude)
  };
}

// Freio contra teste de cartão roubado: no máximo 5 tentativas por hora por conta
const tentativasCartao = new Map();
function frearCartao(contaId) {
  const agora = Date.now();
  const lista = (tentativasCartao.get(contaId) || []).filter((t) => t > agora - 3600_000);
  if (lista.length >= 5) throw erro('Muitas tentativas com cartão. Espere um pouco ou pague com Pix.', 429);
  lista.push(agora); tentativasCartao.set(contaId, lista);
}

async function garantirCliente(c, documento) {
  if (c.asaas_cliente_id) return c.asaas_cliente_id;
  const doc = documentoValido(documento);
  if (!doc) throw erro('CPF ou CNPJ inválido. Confira os números.', 400, { pedirDocumento: true });
  const novo = await chamar('POST', '/customers', { name: c.nome, email: c.email, cpfCnpj: doc, externalReference: c.id, notificationDisabled: false });
  await supabase.from('contas').update({ asaas_cliente_id: novo.id }).eq('id', c.id);
  return novo.id;
}

const dadosAssinatura = (cliente, periodo, c) => ({
  customer: cliente, value: PRECOS[periodo], nextDueDate: hojeBR(), cycle: CICLO[periodo],
  description: `Lembra Aí Premium (${periodo})`, externalReference: c.id,
});

async function guardarAssinatura(c, assinaturaId, periodo) {
  const { error } = await supabase.from('contas').update({
    asaas_assinatura_id: assinaturaId, assinatura_periodo: periodo, assinatura_status: 'aguardando',
  }).eq('id', c.id);
  if (error) throw error;
}

// Depois do cartão: a cobrança costuma voltar aprovada na hora. Libera já, sem esperar o webhook.
async function resultadoCartao(contaId) {
  const c = await lerConta(contaId);
  const pagos = await conferirPagamentos(c).catch((e) => { console.error('Asaas: conferência pós-cartão:', e.message); return false; });
  if (pagos) return { pago: true };
  const aberto = await primeiroAberto(c.asaas_assinatura_id).catch(() => null);
  return { processando: true, pagamento: aberto?.id || null }; // análise antifraude: o webhook ou a conferência liberam depois
}

// Assinar ou pagar a fatura em aberto, com Pix (devolve o QR) ou cartão (cobra na hora).
export async function assinar(contaId, { periodo, forma, documento, cartao, titular, ip } = {}) {
  if (!asaasLigado) throw erro('O pagamento online ainda não está ligado.', 503);
  periodo = periodo === 'mensal' ? 'mensal' : 'anual';
  forma = forma === 'cartao' ? 'cartao' : 'pix';
  let c = await lerConta(contaId);
  if (!c) throw erro('Conta não encontrada', 404);
  const dados = forma === 'cartao' ? lerCartao(cartao, titular, c, ip) : null;
  if (dados) frearCartao(c.id);

  // ----- já existe assinatura -----
  if (c.asaas_assinatura_id && ['ativa', 'aguardando'].includes(c.assinatura_status)) {
    const estavaAguardando = c.assinatura_status === 'aguardando';
    if (await conferirPagamentos(c).catch(() => false)) c = await lerConta(contaId); // pagou agorinha?
    const aberto = await primeiroAberto(c.asaas_assinatura_id);
    if (!aberto) {
      if (estavaAguardando && c.assinatura_status === 'ativa') return { pago: true };
      throw erro('Você já tem uma assinatura ativa e sem nada pra pagar. Pra trocar de plano, cancele a atual primeiro.', 409);
    }

    if (c.assinatura_status === 'aguardando') {
      // Nada pago ainda: dá pra trocar o período e a forma à vontade
      if (forma === 'pix') {
        if (periodo !== c.assinatura_periodo || aberto.billingType === 'CREDIT_CARD') {
          await chamar('POST', `/subscriptions/${encodeURIComponent(c.asaas_assinatura_id)}`, {
            billingType: 'PIX', value: PRECOS[periodo], cycle: CICLO[periodo], description: `Lembra Aí Premium (${periodo})`, updatePendingPayments: true,
          });
          await supabase.from('contas').update({ assinatura_periodo: periodo }).eq('id', c.id);
        }
        const atual = (await primeiroAberto(c.asaas_assinatura_id)) || aberto;
        return { pix: await qrPix(atual) };
      }
      // Cartão: cria a assinatura nova primeiro; só apaga a antiga se o cartão passar
      const nova = await chamar('POST', '/subscriptions', { ...dadosAssinatura(c.asaas_cliente_id, periodo, c), billingType: 'CREDIT_CARD',
        creditCard: dados.creditCard, creditCardHolderInfo: dados.creditCardHolderInfo, remoteIp: dados.remoteIp });
      const antiga = c.asaas_assinatura_id;
      await guardarAssinatura(c, nova.id, periodo);
      await chamar('DELETE', `/subscriptions/${encodeURIComponent(antiga)}`).catch((e) => console.error('Asaas: apagar assinatura antiga:', e.message));
      return resultadoCartao(c.id);
    }

    // Assinatura ativa com renovação em aberto
    if (forma === 'pix') {
      if (aberto.billingType === 'CREDIT_CARD') await chamar('POST', `/payments/${encodeURIComponent(aberto.id)}`, { billingType: 'PIX' });
      return { pix: await qrPix(aberto) };
    }
    await chamar('POST', `/payments/${encodeURIComponent(aberto.id)}/payWithCreditCard`, { creditCard: dados.creditCard, creditCardHolderInfo: dados.creditCardHolderInfo });
    // as próximas renovações passam a cair nesse cartão
    await chamar('PUT', `/subscriptions/${encodeURIComponent(c.asaas_assinatura_id)}/creditCard`, {
      creditCard: dados.creditCard, creditCardHolderInfo: dados.creditCardHolderInfo, remoteIp: dados.remoteIp,
    }).catch((e) => console.error('Asaas: trocar cartão da assinatura:', e.message));
    return resultadoCartao(c.id);
  }

  // ----- assinatura nova -----
  const cliente = await garantirCliente(c, dados?.documento || documento);
  if (forma === 'pix') {
    const nova = await chamar('POST', '/subscriptions', { ...dadosAssinatura(cliente, periodo, c), billingType: 'PIX' });
    await guardarAssinatura(c, nova.id, periodo);
    const aberto = await primeiroAberto(nova.id);
    if (!aberto) throw erro('O Asaas não gerou a cobrança. Tente de novo em instantes.', 502);
    return { pix: await qrPix(aberto) };
  }
  const nova = await chamar('POST', '/subscriptions', { ...dadosAssinatura(cliente, periodo, c), billingType: 'CREDIT_CARD',
    creditCard: dados.creditCard, creditCardHolderInfo: dados.creditCardHolderInfo, remoteIp: dados.remoteIp });
  await guardarAssinatura(c, nova.id, periodo);
  return resultadoCartao(c.id);
}

// O checkout pergunta de tempos em tempos se o Pix já caiu
export async function conferirPagamento(contaId, pagamentoId) {
  if (!asaasLigado) return { pago: false };
  const c = await lerConta(contaId);
  if (!c?.asaas_assinatura_id || !/^[\w-]{3,60}$/.test(String(pagamentoId || ''))) throw erro('Pagamento não encontrado', 404);
  const p = await chamar('GET', `/payments/${encodeURIComponent(pagamentoId)}`);
  const daConta = (p?.subscription && p.subscription === c.asaas_assinatura_id) || (p?.customer && p.customer === c.asaas_cliente_id);
  if (!daConta) throw erro('Pagamento não encontrado', 404);
  if (!PAGOS.includes(p.status)) return { pago: false, status: p.status };
  const { data: ja } = await supabase.from('asaas_pagamentos').select('id').eq('id', p.id).maybeSingle();
  if (!ja) await tratarEvento({ event: 'PAYMENT_RECEIVED', payment: { ...p, subscription: p.subscription || c.asaas_assinatura_id } }, aposMudanca);
  return { pago: true };
}

// Cancela as próximas cobranças. O Premium já pago continua valendo até premium_ate.
export async function cancelarAssinatura(contaId) {
  const c = await lerConta(contaId);
  if (!c?.asaas_assinatura_id || !['ativa', 'aguardando'].includes(c.assinatura_status)) return { ok: true, nada: true };
  if (asaasLigado) {
    await chamar('DELETE', `/subscriptions/${encodeURIComponent(c.asaas_assinatura_id)}`).catch((e) => {
      if (!String(e.message).match(/not found|não encontrad/i)) throw e;
    });
  }
  await supabase.from('contas').update({ assinatura_status: 'cancelada' }).eq('id', c.id);
  return { ok: true, premium_ate: c.premium_ate };
}

// ---------- webhook ----------
function tokenConfere(recebido) {
  if (!TOKEN_WEBHOOK) return false;
  const a = Buffer.from(String(recebido || ''));
  const b = Buffer.from(TOKEN_WEBHOOK);
  return a.length === b.length && timingSafeEqual(a, b);
}

async function contaDoPagamento(p) {
  const tentar = async (col, val) => {
    if (!val) return null;
    const { data } = await supabase.from('contas').select('id, plano, premium_ate, assinatura_periodo, telefone_jid, telefone_verificado_em')
      .eq(col, val).maybeSingle();
    return data;
  };
  return (await tentar('asaas_assinatura_id', p.subscription))
    || (await tentar('asaas_cliente_id', p.customer))
    || (/^[0-9a-f-]{36}$/i.test(p.externalReference || '') ? await tentar('id', p.externalReference) : null);
}

const PAGO = new Set(['PAYMENT_CONFIRMED', 'PAYMENT_RECEIVED', 'PAYMENT_RECEIVED_IN_CASH']); // IN_CASH = confirmado à mão no painel do Asaas
const DESFEITO = new Set(['PAYMENT_REFUNDED', 'PAYMENT_PARTIALLY_REFUNDED', 'PAYMENT_CHARGEBACK_REQUESTED', 'PAYMENT_CHARGEBACK_DISPUTE', 'PAYMENT_DELETED']);
const FIM_ASSINATURA = new Set(['SUBSCRIPTION_DELETED', 'SUBSCRIPTION_INACTIVATED']);

// depois: (contaId, { tipo: 'liberado' | 'desfeito', premium_ate, jid }) — o index.js limpa cache, refaz avisos e avisa no WhatsApp
let aposMudanca = async () => {}; // guardado pra conferência no painel usar o mesmo pós-pagamento do webhook
export function rotasWebhookAsaas(app, depois = async () => {}) {
  aposMudanca = depois;
  app.post('/webhook/asaas', async (req, res) => {
    if (!tokenConfere(req.get('asaas-access-token'))) return res.status(401).json({ erro: 'token inválido' });
    const ev = req.body || {};
    try {
      // Mesmo evento pode chegar mais de uma vez: guarda o id e ignora repetido
      if (ev.id) {
        const { error } = await supabase.from('asaas_eventos').insert({ id: String(ev.id), evento: String(ev.event || '') });
        if (error?.code === '23505') return res.json({ ok: true, repetido: true });
        if (error) throw error;
      }
      await tratarEvento(ev, depois);
      res.json({ ok: true });
    } catch (e) {
      console.error('Webhook Asaas:', e.message);
      // apaga o registro do evento pra deixar o Asaas tentar de novo
      if (ev.id) await supabase.from('asaas_eventos').delete().eq('id', String(ev.id)).then(() => {}, () => {});
      res.status(500).json({ erro: 'falhou, tente de novo' });
    }
  });
}

async function tratarEvento(ev, depois) {
  const tipo = String(ev.event || '');

  if (FIM_ASSINATURA.has(tipo) && ev.subscription?.id) {
    await supabase.from('contas').update({ assinatura_status: 'cancelada' })
      .eq('asaas_assinatura_id', ev.subscription.id).in('assinatura_status', ['ativa', 'aguardando']);
    return;
  }

  const p = ev.payment;
  if (!p?.id) return;

  if (PAGO.has(tipo)) {
    // Confirmado (cartão) e Recebido (quando o dinheiro cai) são o mesmo pagamento: libera uma vez só
    const { data: ja } = await supabase.from('asaas_pagamentos').select('id, status').eq('id', p.id).maybeSingle();
    if (ja?.status === 'pago') return;
    const conta = await contaDoPagamento(p);
    if (!conta) { console.warn(`Asaas: pagamento ${p.id} sem conta ligada`); return; }

    const periodo = conta.assinatura_periodo || (Number(p.value) >= PRECOS.anual * 0.9 ? 'anual' : 'mensal');
    const fimPeriodo = somarPeriodo(p.dueDate || hojeBR(), periodo);
    const novoFim = new Date(fimPeriodo.getTime() + FOLGA_DIAS * 86_400_000);
    const atual = conta.plano === 'premium' && conta.premium_ate ? Date.parse(conta.premium_ate) : 0;
    const premium_ate = new Date(Math.max(novoFim.getTime(), atual || 0)).toISOString();
    const semPrazo = conta.plano === 'premium' && !conta.premium_ate; // liberado à mão sem prazo: não mexe

    if (!semPrazo) {
      const { error } = await supabase.from('contas').update({ plano: 'premium', premium_ate }).eq('id', conta.id);
      if (error) throw error;
    }
    await supabase.from('contas').update({ assinatura_status: 'ativa' }).eq('id', conta.id).eq('asaas_assinatura_id', p.subscription || '');
    const { error: e2 } = await supabase.from('asaas_pagamentos').upsert({
      id: p.id, conta_id: conta.id, assinatura_id: p.subscription || null, valor: p.value ?? null, forma: p.billingType || null,
      vencimento: p.dueDate || null, status: 'pago', liberado_ate: semPrazo ? null : premium_ate, atualizado_em: new Date().toISOString(),
    });
    if (e2) throw e2;
    await depois(conta.id, { tipo: 'liberado', premium_ate: semPrazo ? null : premium_ate, jid: jidDa(conta), primeiro: !atual });
    return;
  }

  if (DESFEITO.has(tipo)) {
    const { data: reg } = await supabase.from('asaas_pagamentos').select('id, conta_id, status').eq('id', p.id).maybeSingle();
    if (!reg || reg.status !== 'pago' || !reg.conta_id) return; // nunca liberou nada: não há o que desfazer
    await supabase.from('asaas_pagamentos').update({ status: tipo === 'PAYMENT_DELETED' ? 'apagado' : 'estornado', atualizado_em: new Date().toISOString() }).eq('id', p.id);
    // Volta pro que valia antes deste pagamento: se ainda houver outro pagamento valendo, mantém até o fim dele
    const { data: outros } = await supabase.from('asaas_pagamentos').select('liberado_ate')
      .eq('conta_id', reg.conta_id).eq('status', 'pago').neq('id', p.id).order('liberado_ate', { ascending: false }).limit(1);
    const resto = outros?.[0]?.liberado_ate && Date.parse(outros[0].liberado_ate) > Date.now() ? outros[0].liberado_ate : null;
    const { data: conta } = await supabase.from('contas').select('id, plano, premium_ate, telefone_jid, telefone_verificado_em').eq('id', reg.conta_id).maybeSingle();
    if (!conta || (conta.plano === 'premium' && !conta.premium_ate)) return; // premium sem prazo (dado à mão): não mexe
    await supabase.from('contas').update(resto ? { plano: 'premium', premium_ate: resto } : { plano: 'gratis', premium_ate: null }).eq('id', conta.id);
    await depois(conta.id, { tipo: 'desfeito', premium_ate: resto, jid: jidDa(conta) });
  }
}

function jidDa(conta) {
  if (!conta?.telefone_verificado_em || !conta.telefone_jid) return null;
  try { return decifrar(conta.telefone_jid, ctx('contas', 'telefone_jid', conta.id)); } catch { return null; }
}
