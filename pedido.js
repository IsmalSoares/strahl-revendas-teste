/* Simulador de Pedido · Revenda STRAHL
   Catálogo: data/produtos.json (mesma base do pré-orçamento, Tabela 059).
   Preço revenda = preço de tabela × (1 − desconto de revenda), limitado ao desconto máximo do item.
   Envio: POST para o Google Apps Script (config.json → envio.url_apps_script), que manda
   o pedido para marketing@strahl.com e a confirmação de recebimento para o cliente. */
"use strict";
const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const semAcento = (s) => String(s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
const soDig = (s) => String(s || "").replace(/\D/g, "");
const r2 = (v) => Math.round((v + Number.EPSILON) * 100) / 100;
const r4 = (v) => Math.round((v + Number.EPSILON) * 10000) / 10000;
const brl = (v) => "R$ " + (v || 0).toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

let CFG, PRODUTOS = [], TABELA = "";
const CHAVE = "strahl-revenda-pedido";
const S = { itens: [], cad: {}, frete: "CIF", cidadeFrete: "", transportadora: "", pagamento: "21ddl", obs: "", cat: "Todos", q: "", f: {} };

/* ---------- categorias simplificadas para o lojista ---------- */
const GRUPOS = [
  ["Tomadas e Plugues", (c) => c.startsWith("Tomadas e Plugues") || c.startsWith("Plugue Fixo") || c === "Tomada Modelo Alemão"],
  ["Mining Block", (c) => c === "Mining Block"],
  ["Caixas de Medição", (c) => c === "Caixas de Medição" || c.startsWith("Saneamento")],
  ["Caixas Plásticas", (c) => c === "Caixas Plásticas"],
  ["Unidades Combinadas", (c) => c === "Unidades Combinadas"],
  ["Quadros", (c) => c === "Quadros de Distribuição"],
  ["Acessórios e outros", () => true],
];
const grupoDe = (cat) => GRUPOS.find(([, t]) => t(cat))[0];
const FILTROS_TP = [["tipo", "Tipo"], ["corrente", "Corrente"], ["polos", "Pólos"], ["tensao", "Tensão"], ["ip", "Proteção"]];
const ORDEM = { corrente: (v) => parseInt(v) || 0 };

/* ---------- preço ---------- */
function descontoItem(p) {
  if (CFG.precos_ja_com_desconto) return 0; // versão publicada: o catálogo já vem com o preço de revenda
  const d = CFG.desconto_revenda;
  return p.desc_max != null ? Math.min(d, p.desc_max) : d;
}
function unitario(p) {
  if (p.preco == null || p.sob_consulta) return null;
  return r4(p.preco * (1 - descontoItem(p)));
}
function calc(it) {
  if (it.unit == null) return { cotar: true, total: 0, ipi: 0 };
  const total = r2(it.unit * it.qtd);
  return { cotar: false, total, ipi: r2(total * (it.ipi || 0)) };
}
function categoriasFreteGratis(it) {
  return CFG.frete.cif_gratis.find((g) => g.categorias.some((c) => (it.categoria || "").startsWith(c)));
}
function totais() {
  const t = { produtos: 0, ipi: 0, aCotar: 0, porGrupo: {}, frete: 0, freteGratis: false, freteTxt: "", desconto: 0, total: 0, faltaGratis: null };
  for (const it of S.itens) {
    const c = calc(it);
    if (c.cotar) { t.aCotar++; continue; }
    t.produtos += c.total; t.ipi += c.ipi;
    const g = categoriasFreteGratis(it);
    if (g) t.porGrupo[g.grupo] = (t.porGrupo[g.grupo] || 0) + c.total;
  }
  t.produtos = r2(t.produtos); t.ipi = r2(t.ipi);
  // frete
  if (S.frete === "FOB") { t.freteTxt = "Por conta do cliente (FOB)"; }
  else {
    const atingido = CFG.frete.cif_gratis.find((g) => (t.porGrupo[g.grupo] || 0) >= g.minimo);
    if (atingido) { t.freteGratis = true; t.freteTxt = "Grátis (CIF)"; }
    else {
      const principal = CFG.frete.cif_gratis[0];
      t.faltaGratis = { grupo: principal.grupo, falta: r2(principal.minimo - (t.porGrupo[principal.grupo] || 0)), minimo: principal.minimo, atual: t.porGrupo[principal.grupo] || 0 };
      const cid = CFG.frete.cidades.find((c) => c.nome === S.cidadeFrete);
      if (cid && t.produtos > 0) {
        const tf = CFG.frete.tarifa;
        t.frete = r2(Math.max(tf.minimo, tf.base + tf.por_km * cid.km));
        t.freteTxt = "Estimado até " + cid.nome;
      } else t.freteTxt = S.cidadeFrete ? "Calculado na análise" : "Escolha a cidade";
    }
  }
  const pag = CFG.pagamento.find((p) => p.id === S.pagamento);
  if (pag && pag.desconto) t.desconto = r2(t.produtos * pag.desconto);
  t.total = r2(t.produtos + t.ipi + t.frete - t.desconto);
  return t;
}

/* ---------- busca ---------- */
function indexar() {
  for (const p of PRODUTOS) {
    p._grupo = grupoDe(p.categoria || "");
    p._busca = semAcento([p.codigo, p.descricao, p.categoria, p.grupo, p.tp && Object.values(p.tp).join(" ")].join(" ")).replace(/[\/\-]/g, " ");
    p._cod = semAcento(p.codigo).replace(/[\/\-\s]/g, "");
  }
}
function filtrados(ignorarFiltro) {
  const termos = semAcento(S.q).replace(/[\/\-]/g, " ").split(/\s+/).filter(Boolean);
  const qCod = semAcento(S.q).replace(/[\/\-\s]/g, "");
  return PRODUTOS.filter((p) => {
    if (S.cat !== "Todos" && p._grupo !== S.cat) return false;
    if (S.cat === "Tomadas e Plugues" && p.tp) {
      for (const [k] of FILTROS_TP) if (k !== ignorarFiltro && S.f[k] && p.tp[k] !== S.f[k]) return false;
    }
    if (!termos.length) return true;
    if (qCod.length >= 3 && p._cod.startsWith(qCod)) return true;
    return termos.every((t) => p._busca.includes(t));
  });
}
function renderCats() {
  const cont = {};
  for (const p of PRODUTOS) cont[p._grupo] = (cont[p._grupo] || 0) + 1;
  $("#cats").innerHTML = ["Todos", ...GRUPOS.map(([g]) => g)].filter((g) => g === "Todos" || cont[g])
    .map((g) => `<button type="button" data-cat="${esc(g)}" class="${S.cat === g ? "on" : ""}">${esc(g)}<small>${g === "Todos" ? PRODUTOS.length : cont[g]}</small></button>`).join("");
}
function renderFiltros() {
  const box = $("#filtros-tp");
  if (S.cat !== "Tomadas e Plugues") { box.classList.add("hidden"); return; }
  box.classList.remove("hidden");
  box.innerHTML = FILTROS_TP.map(([k, nome]) => {
    const vals = [...new Set(filtrados(k).map((p) => p.tp && p.tp[k]).filter(Boolean))];
    vals.sort((a, b) => (ORDEM[k] ? ORDEM[k](a) - ORDEM[k](b) : String(a).localeCompare(String(b))));
    return `<label>${nome}<select data-f="${k}"><option value="">Todos</option>${vals.map((v) => `<option ${S.f[k] === v ? "selected" : ""}>${esc(v)}</option>`).join("")}</select></label>`;
  }).join("");
}
function renderResultados() {
  const lista = filtrados();
  const max = 60;
  $("#contagem").textContent = lista.length ? `${lista.length.toLocaleString("pt-BR")} produto(s)${lista.length > max ? ` · mostrando ${max}, refine a busca` : ""}` : "";
  if (!lista.length) { $("#resultados").innerHTML = `<div class="vazio">Nenhum produto encontrado. Tente outro termo ou descreva o item em "Não encontrou?".</div>`; return; }
  const noPedido = new Set(S.itens.map((i) => i.codigo));
  $("#resultados").innerHTML = lista.slice(0, max).map((p) => {
    const u = unitario(p);
    const emb = p.embalagem > 1 ? p.embalagem : 1;
    const preco = !CFG.mostrar_precos ? "" : u == null ? `<span class="cotar">A COTAR</span>`
      : `<b>${brl(u)}</b><small>un. + IPI ${Math.round((p.ipi || 0) * 10000) / 100}%</small>`;
    return `<div class="prod ${noPedido.has(p.codigo) ? "no" : ""}" data-cod="${esc(p.codigo)}">
      <div><div class="cod">${esc(p.codigo)}<span>${esc(p.categoria.replace("Tomadas e Plugues — ", ""))}</span></div>
      <div class="desc">${esc(p.descricao)}${emb > 1 ? ` · emb. ${emb} un.` : ""}</div></div>
      <div class="preco">${preco}</div>
      <div class="add"><input type="number" min="1" step="1" value="${emb}" aria-label="Quantidade"><button class="btn pri" type="button">${noPedido.has(p.codigo) ? "+ Mais" : "Adicionar"}</button></div>
    </div>`;
  }).join("");
}
function renderBusca() { renderCats(); renderFiltros(); renderResultados(); }

/* ---------- pedido ---------- */
const PROD = new Map();
function adicionar(codigo, qtd) {
  const p = PROD.get(codigo);
  if (!p || !(qtd > 0)) return;
  const ex = S.itens.find((i) => i.codigo === codigo);
  if (ex) ex.qtd += qtd;
  else S.itens.push({ codigo, descricao: p.descricao, categoria: p.categoria, qtd, unit: unitario(p), ipi: p.ipi || 0, ncm: p.ncm, embalagem: p.embalagem || 1 });
  salvar(); renderPedido(); renderResultados();
  toast(`${codigo} adicionado ao pedido`);
}
function adicionarLivre() {
  const txt = $("#livre-texto").value.trim();
  const qtd = parseInt($("#livre-qtd").value) || 1;
  if (!txt) { $("#livre-texto").focus(); return; }
  S.itens.push({ codigo: "ESPECIAL-" + (S.itens.filter((i) => i.livre).length + 1), descricao: txt, categoria: "", qtd, unit: null, ipi: 0, livre: true });
  $("#livre-texto").value = ""; $("#livre-qtd").value = 1;
  salvar(); renderPedido(); toast("Item adicionado para cotação");
}
function renderPedido() {
  const t = totais();
  $("#qtd-itens").textContent = S.itens.length;
  $("#mob-itens").textContent = `${S.itens.length} ${S.itens.length === 1 ? "item" : "itens"}`;
  $("#mob-total").textContent = brl(t.total);
  $("#itens").innerHTML = S.itens.length ? S.itens.map((it, i) => {
    const c = calc(it);
    return `<div class="item" data-i="${i}">
      <div class="nome"><b>${esc(it.livre ? "Item a cotar" : it.codigo)}</b><div>${esc(it.descricao)}</div></div>
      <div class="val">${c.cotar ? "A COTAR" : brl(c.total)}</div>
      <div class="ctl"><input type="number" min="1" value="${it.qtd}" aria-label="Quantidade"><small>${c.cotar ? "" : "× " + brl(it.unit)}</small><button class="link" type="button">remover</button></div>
    </div>`;
  }).join("") : `<p class="ajuda">Nenhum item ainda. Busque e adicione produtos ao lado.</p>`;

  let h = "";
  const min = CFG.faturamento_minimo;
  if (S.itens.length && t.produtos < min) h += `<div class="alerta">Faturamento mínimo: ${brl(min)}. Faltam <b>${brl(min - t.produtos)}</b>.</div>`;
  else if (S.frete === "CIF" && t.faltaGratis && t.faltaGratis.falta > 0 && t.produtos > 0)
    h += `<div class="alerta">Faltam <b>${brl(t.faltaGratis.falta)}</b> em ${esc(t.faltaGratis.grupo.toLowerCase())} para o <b>frete grátis</b>.</div>`;
  h += `<div class="totais">
    <div><span>Produtos (preço revenda)</span><b>${brl(t.produtos)}</b></div>
    <div><span>IPI</span><span>${brl(t.ipi)}</span></div>
    <div><span>Frete <span class="info">${esc(t.freteTxt)}</span></span><span class="${t.freteGratis ? "verde" : ""}">${t.freteGratis ? "Grátis" : S.frete === "FOB" ? "—" : brl(t.frete)}</span></div>
    ${t.desconto ? `<div class="verde"><span>Desconto à vista</span><span>− ${brl(t.desconto)}</span></div>` : ""}
    <div class="tot"><span>Total estimado</span><span>${brl(t.total)}</span></div>
    ${t.aCotar ? `<span class="info">+ ${t.aCotar} item(ns) a cotar</span>` : ""}
    <span class="info">ICMS incluso. ICMS-ST (revenda) calculado na análise.</span>
  </div>`;
  $("#totais").innerHTML = h;
  renderFrete(t);
  renderPagamento(t);
  renderRevisao(t);
}

/* ---------- entrega e pagamento ---------- */
function renderFrete(t) {
  $("#transp-box").classList.toggle("hidden", S.frete !== "FOB");
  $("#cidade-frete").closest("label").classList.toggle("hidden", S.frete === "FOB");
  const box = $("#frete-res");
  box.className = "frete-res";
  if (S.frete === "FOB") { box.innerHTML = "Você retira na fábrica STRAHL (São Paulo, zona norte) ou envia sua transportadora. Sem custo de frete no pedido."; return; }
  if (t.freteGratis) { box.classList.add("gratis"); box.innerHTML = "<b>Frete grátis!</b> Seu pedido atingiu o mínimo para entrega CIF por conta da STRAHL."; return; }
  const fg = t.faltaGratis;
  const pctBarra = fg ? Math.min(100, Math.round((fg.atual / fg.minimo) * 100)) : 0;
  const linhaGratis = fg ? `Frete grátis em ${esc(fg.grupo.toLowerCase())} a partir de ${brl(fg.minimo)}${CFG.frete.cif_gratis[1] ? ` (caixas de medição a partir de ${brl(CFG.frete.cif_gratis[1].minimo)})` : ""}.` : "";
  const valor = t.frete ? `Frete estimado: <b>${brl(t.frete)}</b> (${esc(t.freteTxt.replace(/^E/, "e"))}, confirmado na análise).`
    : S.cidadeFrete === "outra" ? "Frete para sua cidade será calculado na análise do pedido." : "Escolha a cidade para estimar o frete.";
  box.innerHTML = `${valor}<br><small>${linhaGratis}</small><div class="barra"><i style="width:${pctBarra}%"></i></div>`;
}
function renderPagamento(t) {
  $("#op-pag").innerHTML = CFG.pagamento.map((p) => {
    const ok = !t.produtos || t.produtos >= p.minimo;
    return `<label class="opcao ${ok ? "" : "off"}"><input type="radio" name="pag" value="${p.id}" ${S.pagamento === p.id ? "checked" : ""}>
      <span><b>${esc(p.nome)}</b><small>${p.minimo > CFG.faturamento_minimo ? `Pedidos a partir de ${brl(p.minimo)}. ` : ""}Sujeito à análise de crédito.</small></span></label>`;
  }).join("");
}

/* ---------- cadastro ---------- */
const CAMPOS = ["cnpj", "ie", "razao", "fantasia", "segmento", "cep", "logradouro", "numero", "complemento", "bairro", "cidade", "uf", "contato", "cargo", "telefone", "email", "email_nf"];
function lerCadastro() { for (const k of CAMPOS) S.cad[k] = $("#" + k).value.trim(); }
function preencherCadastro() { for (const k of CAMPOS) if (S.cad[k] != null) $("#" + k).value = S.cad[k]; }
function cnpjValido(c) {
  c = soDig(c);
  if (c.length !== 14 || /^(\d)\1+$/.test(c)) return false;
  const dv = (base) => { let s = 0, pe = base.length - 7; for (let i = 0; i < base.length; i++) { s += +base[i] * pe--; if (pe < 2) pe = 9; } const r = s % 11; return r < 2 ? 0 : 11 - r; };
  return dv(c.slice(0, 12)) === +c[12] && dv(c.slice(0, 13)) === +c[13];
}
const fmtCnpj = (c) => soDig(c).replace(/^(\d{2})(\d{3})(\d{3})(\d{4})(\d{2}).*/, "$1.$2.$3/$4-$5");
const fmtCep = (c) => soDig(c).replace(/^(\d{5})(\d{3}).*/, "$1-$2");
function fmtFone(v) {
  const d = soDig(v).slice(0, 11);
  if (d.length < 10) return v;
  return d.length === 11 ? d.replace(/(\d{2})(\d{5})(\d{4})/, "($1) $2-$3") : d.replace(/(\d{2})(\d{4})(\d{4})/, "($1) $2-$3");
}
function status(id, txt, cls) { const el = $(id); el.textContent = txt; el.className = "dica " + (cls || ""); }
async function buscarCnpj() {
  const c = soDig($("#cnpj").value);
  if (c.length !== 14) return;
  $("#cnpj").value = fmtCnpj(c);
  if (!cnpjValido(c)) { status("#cnpj-status", "CNPJ inválido", "erro"); return; }
  status("#cnpj-status", "buscando…");
  try {
    const r = await fetch(`https://brasilapi.com.br/api/cnpj/v1/${c}`);
    if (!r.ok) throw new Error(r.status);
    const d = await r.json();
    const set = (id, v) => { if (v && !$("#" + id).value.trim()) $("#" + id).value = v; };
    set("razao", d.razao_social); set("fantasia", d.nome_fantasia);
    set("cep", d.cep ? fmtCep(d.cep) : ""); set("logradouro", [d.descricao_tipo_de_logradouro, d.logradouro].filter(Boolean).join(" "));
    set("numero", d.numero); set("complemento", d.complemento); set("bairro", d.bairro);
    set("cidade", d.municipio ? titulo(d.municipio) : ""); set("uf", d.uf);
    set("telefone", d.ddd_telefone_1 ? fmtFone(d.ddd_telefone_1) : ""); set("email", (d.email || "").toLowerCase());
    S.cad.situacao = d.descricao_situacao_cadastral || "";
    S.cad.cnae = d.cnae_fiscal_descricao || "";
    const ativa = !d.descricao_situacao_cadastral || /ATIVA/i.test(d.descricao_situacao_cadastral);
    status("#cnpj-status", ativa ? "✓ encontrado na Receita" : `situação: ${d.descricao_situacao_cadastral}`, ativa ? "ok" : "erro");
    sincronizarCidade(); lerCadastro(); salvar(); renderPedido();
  } catch { status("#cnpj-status", "preencha manualmente"); }
}
const titulo = (s) => String(s).toLowerCase().replace(/(^|\s)(\S)/g, (m, a, b) => a + b.toUpperCase()).replace(/\b(De|Da|Do|Dos|Das|E)\b/g, (m) => m.toLowerCase());
async function buscarCep() {
  const c = soDig($("#cep").value);
  if (c.length !== 8) return;
  $("#cep").value = fmtCep(c);
  status("#cep-status", "buscando…");
  try {
    const d = await (await fetch(`https://viacep.com.br/ws/${c}/json/`)).json();
    if (d.erro) throw 0;
    $("#logradouro").value ||= d.logradouro || ""; $("#bairro").value ||= d.bairro || "";
    $("#cidade").value = d.localidade || $("#cidade").value; $("#uf").value = d.uf || $("#uf").value;
    status("#cep-status", "✓", "ok");
    sincronizarCidade(); lerCadastro(); salvar(); renderPedido();
  } catch { status("#cep-status", "não encontrado"); }
}
function sincronizarCidade() {
  const cid = semAcento($("#cidade").value);
  if (!cid) return;
  const achou = CFG.frete.cidades.find((c) => semAcento(c.nome) === cid);
  S.cidadeFrete = achou ? achou.nome : "outra";
  $("#cidade-frete").value = S.cidadeFrete;
}

/* ---------- revisão, validação e envio ---------- */
function renderRevisao(t) {
  const c = S.cad;
  const pag = CFG.pagamento.find((p) => p.id === S.pagamento);
  $("#revisao").innerHTML = `<div class="rev">
    <div><b>Empresa</b>${esc(c.razao || "—")}<br>${esc(c.cnpj || "")}${c.cidade ? "<br>" + esc(c.cidade + "/" + (c.uf || "")) : ""}</div>
    <div><b>Contato</b>${esc(c.contato || "—")}<br>${esc(c.email || "")}<br>${esc(c.telefone || "")}</div>
    <div><b>Entrega</b>${S.frete === "FOB" ? "FOB · por conta do cliente" : "CIF · " + esc(t.freteTxt) + (t.frete ? " · " + brl(t.frete) : "")}</div>
    <div><b>Pagamento</b>${esc(pag ? pag.nome : "")}</div>
  </div>
  <div class="rev"><div><b>Itens</b>${S.itens.length} item(ns)${t.aCotar ? ` · ${t.aCotar} a cotar` : ""}</div><div><b>Total estimado</b><span style="font:800 1.2rem Montserrat,sans-serif">${brl(t.total)}</span></div></div>`;
}
function validar() {
  lerCadastro();
  $$(".invalido").forEach((e) => e.classList.remove("invalido"));
  const falta = [];
  const marca = (id, nome) => { $("#" + id).classList.add("invalido"); falta.push(nome); };
  if (!S.itens.length) return { msg: "Adicione pelo menos um produto ao pedido.", alvo: "#sec-produtos" };
  const t = totais();
  if (t.produtos < CFG.faturamento_minimo && !t.aCotar) return { msg: `O faturamento mínimo é ${brl(CFG.faturamento_minimo)}. Adicione mais itens.`, alvo: "#sec-produtos" };
  if (!cnpjValido(S.cad.cnpj)) marca("cnpj", "CNPJ");
  for (const [id, nome] of [["razao", "razão social"], ["segmento", "tipo de empresa"], ["cep", "CEP"], ["logradouro", "endereço"], ["numero", "número"], ["bairro", "bairro"], ["cidade", "cidade"], ["uf", "UF"], ["contato", "nome do comprador"], ["telefone", "telefone"]])
    if (!S.cad[id]) marca(id, nome);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(S.cad.email)) marca("email", "e-mail");
  if (S.cad.email_nf && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(S.cad.email_nf)) marca("email_nf", "e-mail da nota fiscal");
  if (falta.length) return { msg: "Confira no cadastro: " + falta.join(", ") + ".", alvo: "#sec-cadastro" };
  const pag = CFG.pagamento.find((p) => p.id === S.pagamento);
  if (pag && t.produtos < pag.minimo) return { msg: `${pag.nome} vale para pedidos a partir de ${brl(pag.minimo)}. Escolha outra condição.`, alvo: "#sec-entrega" };
  if (S.frete === "CIF" && !S.cidadeFrete) { $("#cidade-frete").classList.add("invalido"); return { msg: "Escolha a cidade de entrega.", alvo: "#sec-entrega" }; }
  if (!$("#aceite").checked || !$("#lgpd").checked) return { msg: "Marque as duas confirmações para enviar.", alvo: "#sec-envio" };
  return null;
}
function gerarNumero() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `RV-${String(d.getFullYear()).slice(2)}${p(d.getMonth() + 1)}${p(d.getDate())}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
}
function montarPedido() {
  const t = totais();
  const pag = CFG.pagamento.find((p) => p.id === S.pagamento);
  const q = new URLSearchParams(location.search);
  return {
    numero: gerarNumero(),
    data: new Date().toISOString(),
    tabela: TABELA,
    desconto_revenda: CFG.desconto_revenda,
    empresa: { ...S.cad, cnpj: fmtCnpj(S.cad.cnpj), cep: fmtCep(S.cad.cep) },
    entrega: {
      modalidade: S.frete,
      cidade: S.frete === "CIF" ? (S.cidadeFrete === "outra" ? S.cad.cidade : S.cidadeFrete) : "",
      transportadora: S.frete === "FOB" ? $("#transportadora").value.trim() : "",
      frete_gratis: t.freteGratis, frete_estimado: t.frete, descricao: t.freteTxt,
    },
    pagamento: pag ? pag.nome : "",
    observacoes: $("#obs").value.trim(),
    itens: S.itens.map((it) => { const c = calc(it); return { codigo: it.livre ? "" : it.codigo, descricao: it.descricao, qtd: it.qtd, unit: it.unit, total: c.total, ipi_pct: it.ipi, ipi: c.ipi, ncm: it.ncm || "", cotar: c.cotar }; }),
    totais: { produtos: t.produtos, ipi: t.ipi, frete: t.frete, desconto: t.desconto, total: t.total, a_cotar: t.aCotar },
    origem: { pagina: location.href.split("?")[0], ...Object.fromEntries([...q].filter(([k]) => /^(utm_|gclid|fbclid)/.test(k))) },
    site: $("#site").value, // honeypot
  };
}
let ULTIMO = null;
async function enviar(canal) {
  canal = canal === "whatsapp" ? "whatsapp" : "email";
  const v = validar();
  if (v) { $("#erro").textContent = v.msg; document.querySelector(v.alvo).scrollIntoView({ behavior: "smooth", block: "start" }); return; }
  $("#erro").textContent = "";
  const pedido = montarPedido();
  pedido.canal = canal;
  ULTIMO = pedido;
  const url = CFG.envio.url_apps_script;
  const btn = canal === "whatsapp" ? $("#btn-enviar-whats") : $("#btn-enviar");
  const rotulo = btn.textContent;
  // A janela do WhatsApp precisa abrir no clique (senão o navegador bloqueia); o endereço entra depois do envio.
  const janela = canal === "whatsapp" ? window.open("", "_blank") : null;
  if (!url) { abrirWhats(janela, pedido); concluir(pedido, true); return; }
  $$("#btn-enviar, #btn-enviar-whats").forEach((b) => (b.disabled = true)); btn.textContent = "Enviando…";
  try {
    const r = await fetch(url, { method: "POST", body: JSON.stringify(pedido) });
    const j = await r.json();
    if (!j.ok) throw new Error(j.erro || "falha no envio");
    if (j.numero) pedido.numero = j.numero;
    if (window.fbq) fbq("track", "Lead", { value: pedido.totais.total, currency: "BRL" });
    if (window.gtag) gtag("event", "generate_lead", { value: pedido.totais.total, currency: "BRL" });
    abrirWhats(janela, pedido);
    concluir(pedido, false);
  } catch (e) {
    if (janela) janela.close();
    $("#erro").innerHTML = `Não conseguimos enviar agora (${esc(e.message)}). Tente de novo ou <a href="${mailto(pedido)}">envie por e-mail</a>.`;
  } finally { $$("#btn-enviar, #btn-enviar-whats").forEach((b) => (b.disabled = false)); btn.textContent = rotulo; }
}
function textoWhats(p) {
  const MAX = 25, e = p.empresa;
  const l = [`Olá, ${(CFG.contato.nome || "").split(" ")[0] || "STRAHL"}! Enviei pelo site o pedido de revenda *${p.numero}*.`, "",
    `*${e.razao}*`, `CNPJ ${e.cnpj} · ${e.cidade}/${e.uf}`, `${e.contato} · ${e.telefone}`, "", "*Itens*"];
  for (const it of p.itens.slice(0, MAX)) l.push(`• ${it.qtd}x ${it.codigo || "A COTAR"} ${it.descricao.slice(0, 60)}${it.cotar ? "" : " = " + brl(it.total)}`);
  if (p.itens.length > MAX) l.push(`• + ${p.itens.length - MAX} itens (lista completa no e-mail)`);
  l.push("", `Total estimado: *${brl(p.totais.total)}*`, `Frete: ${p.entrega.modalidade === "FOB" ? "FOB (por minha conta)" : "CIF " + p.entrega.cidade + (p.entrega.frete_gratis ? " (grátis)" : "")}`, `Pagamento: ${p.pagamento}`);
  if (p.observacoes) l.push(`Obs.: ${p.observacoes}`);
  l.push("", `Cópia enviada para ${e.email}.`);
  return l.join("\n");
}
function abrirWhats(janela, p) {
  if (p.canal !== "whatsapp") { $("#ok-whats").classList.add("hidden"); return; }
  const link = `https://wa.me/${CFG.contato.whatsapp}?text=${encodeURIComponent(textoWhats(p))}`;
  $("#ok-whats-link").href = link;
  $("#ok-whats").classList.remove("hidden");
  if (janela && !janela.closed) janela.location.href = link;
}
function textoPedido(p) {
  const l = [`Pedido ${p.numero} - ${p.empresa.razao} (${p.empresa.cnpj})`, `${p.empresa.cidade}/${p.empresa.uf} · ${p.empresa.contato} · ${p.empresa.telefone} · ${p.empresa.email}`, ""];
  for (const it of p.itens) l.push(`${it.qtd}x ${it.codigo || "A COTAR"} ${it.descricao}${it.cotar ? "" : " = " + brl(it.total)}`);
  l.push("", `Produtos: ${brl(p.totais.produtos)} · IPI: ${brl(p.totais.ipi)} · Frete: ${p.entrega.modalidade} ${p.entrega.frete_gratis ? "grátis" : brl(p.totais.frete)}`, `Total estimado: ${brl(p.totais.total)}`, `Pagamento: ${p.pagamento}`);
  if (p.observacoes) l.push("Obs.: " + p.observacoes);
  return l.join("\n");
}
const mailto = (p) => `mailto:${CFG.envio.email_strahl}?subject=${encodeURIComponent("Pedido revenda " + p.numero + " - " + p.empresa.razao)}&body=${encodeURIComponent(textoPedido(p))}`;
function concluir(p, teste) {
  renderImpressao(p);
  $("#tela-pedido").classList.add("hidden"); $("#barra-mob").classList.add("hidden"); $(".etapas").classList.add("hidden");
  $("#tela-ok").classList.remove("hidden");
  $("#ok-numero").textContent = p.numero; $("#ok-email").textContent = p.empresa.email;
  if (teste) $("#ok-msg").innerHTML = "Pedido montado. Assim que o envio automático estiver ligado, o resumo vai para o seu e-mail e para a STRAHL.";
  $("#ok-teste").innerHTML = teste ? `<b>Modo de teste:</b> o envio automático de e-mail ainda não está ligado (config.json → envio.url_apps_script). <a href="${mailto(p)}">Enviar este pedido por e-mail para ${esc(CFG.envio.email_strahl)}</a>.` : "";
  scrollTo(0, 0);
  S.itens = []; salvar();
}
function renderImpressao(p) {
  p = p || montarPedido();
  const e = p.empresa;
  $("#impressao").innerHTML = `<div class="cab"><img src="assets/img/logo-strahl.png" alt="STRAHL"><div><b>Pedido de revenda ${esc(p.numero)}</b><br>${new Date(p.data).toLocaleString("pt-BR")} · Tabela ${esc(p.tabela)}</div></div>
    <div class="tarja">Pedido sujeito a confirmação. A STRAHL enviará a confirmação com prazo de entrega e condição de pagamento após a análise do cadastro e do estoque.</div>
    <div class="blocos"><div><b>${esc(e.razao)}</b><br>CNPJ ${esc(e.cnpj)} · IE ${esc(e.ie || "—")}<br>${esc(e.logradouro)}, ${esc(e.numero)} ${esc(e.complemento || "")} · ${esc(e.bairro)}<br>${esc(e.cidade)}/${esc(e.uf)} · CEP ${esc(e.cep)}</div>
    <div>${esc(e.contato)} ${e.cargo ? "(" + esc(e.cargo) + ")" : ""}<br>${esc(e.telefone)} · ${esc(e.email)}<br>Entrega: ${p.entrega.modalidade === "FOB" ? "FOB (por conta do cliente)" : "CIF · " + esc(p.entrega.cidade)}<br>Pagamento: ${esc(p.pagamento)}</div></div>
    <table><thead><tr><th>Qtd.</th><th>Código</th><th>Descrição</th><th class="r">Unit.</th><th class="r">IPI</th><th class="r">Total</th></tr></thead><tbody>
    ${p.itens.map((it) => `<tr><td>${it.qtd}</td><td>${esc(it.codigo || "—")}</td><td>${esc(it.descricao)}</td><td class="r">${it.cotar ? "A COTAR" : brl(it.unit)}</td><td class="r">${it.cotar ? "" : brl(it.ipi)}</td><td class="r">${it.cotar ? "" : brl(it.total)}</td></tr>`).join("")}
    </tbody></table>
    <p>Produtos: <b>${brl(p.totais.produtos)}</b> · IPI: ${brl(p.totais.ipi)} · Frete: ${p.entrega.frete_gratis ? "grátis" : p.entrega.modalidade === "FOB" ? "FOB" : brl(p.totais.frete)}${p.totais.desconto ? " · Desconto à vista: −" + brl(p.totais.desconto) : ""} · <b>Total estimado: ${brl(p.totais.total)}</b></p>
    <p style="font-size:9px;color:#555;margin-top:10px">Valores estimados com desconto de revenda sobre a Tabela STRAHL ${esc(p.tabela)}. ICMS incluso; ICMS-ST, frete, estoque, prazo e condição de pagamento confirmados após análise. Materiais Elétricos Strahl Ltda · CNPJ 04.562.596/0001-74 · marketing@strahl.com</p>`;
}

/* ---------- utilidades de tela ---------- */
function salvar() {
  try { localStorage.setItem(CHAVE, JSON.stringify({ itens: S.itens, cad: S.cad, frete: S.frete, cidadeFrete: S.cidadeFrete, pagamento: S.pagamento })); } catch {}
}
function restaurar() {
  try { Object.assign(S, JSON.parse(localStorage.getItem(CHAVE)) || {}); } catch {}
  // reprecifica pelos dados atuais
  S.itens = (S.itens || []).filter((it) => it.livre || PROD.has(it.codigo)).map((it) => it.livre ? it : { ...it, unit: unitario(PROD.get(it.codigo)), ipi: PROD.get(it.codigo).ipi || 0 });
}
let toastT;
function toast(msg) {
  let el = $("#toast");
  if (!el) { el = document.createElement("div"); el.id = "toast"; el.style.cssText = "position:fixed;left:50%;bottom:96px;transform:translateX(-50%);background:#14181f;color:#fff;padding:11px 18px;border-radius:99px;font-size:.86rem;z-index:99;box-shadow:0 8px 24px rgba(0,0,0,.25);transition:opacity .3s"; document.body.appendChild(el); }
  el.textContent = msg; el.style.opacity = 1;
  clearTimeout(toastT); toastT = setTimeout(() => (el.style.opacity = 0), 1800);
}
const SECOES = ["produtos", "cadastro", "entrega", "envio"];
function etapaAtual() {
  let atual = "produtos";
  for (const s of SECOES) if ($("#sec-" + s).getBoundingClientRect().top < 200) atual = s;
  $$(".etapas li").forEach((li) => { const i = SECOES.indexOf(li.dataset.etapa); li.classList.toggle("on", li.dataset.etapa === atual); li.classList.toggle("feito", i < SECOES.indexOf(atual)); });
  const prox = SECOES[SECOES.indexOf(atual) + 1];
  $("#btn-ir").textContent = prox ? "Continuar" : "Escolher como enviar";
  $("#btn-ir").dataset.prox = prox || "";
}
const irPara = (s) => $("#sec-" + s).scrollIntoView({ behavior: "smooth", block: "start" });

function ligar() {
  let tq;
  $("#q").addEventListener("input", (e) => { clearTimeout(tq); tq = setTimeout(() => { S.q = e.target.value; renderFiltros(); renderResultados(); }, 160); });
  $("#limpar").addEventListener("click", () => { S.q = ""; S.f = {}; S.cat = "Todos"; $("#q").value = ""; renderBusca(); });
  $("#cats").addEventListener("click", (e) => { const b = e.target.closest("button"); if (!b) return; S.cat = b.dataset.cat; S.f = {}; renderBusca(); });
  $("#filtros-tp").addEventListener("change", (e) => { S.f[e.target.dataset.f] = e.target.value; renderFiltros(); renderResultados(); });
  $("#resultados").addEventListener("click", (e) => {
    const b = e.target.closest("button"); if (!b) return;
    const row = b.closest(".prod");
    adicionar(row.dataset.cod, parseInt(row.querySelector("input").value) || 1);
  });
  $("#resultados").addEventListener("keydown", (e) => { if (e.key === "Enter" && e.target.matches("input")) e.target.closest(".prod").querySelector("button").click(); });
  $("#livre-add").addEventListener("click", adicionarLivre);
  $("#itens").addEventListener("change", (e) => {
    const i = +e.target.closest(".item").dataset.i; const q = parseInt(e.target.value);
    if (q > 0) S.itens[i].qtd = q; salvar(); renderPedido(); renderResultados();
  });
  $("#itens").addEventListener("click", (e) => {
    if (!e.target.matches(".link")) return;
    S.itens.splice(+e.target.closest(".item").dataset.i, 1); salvar(); renderPedido(); renderResultados();
  });
  $("#btn-limpar-pedido").addEventListener("click", () => { if (S.itens.length && confirm("Remover todos os itens do pedido?")) { S.itens = []; salvar(); renderPedido(); renderResultados(); } });
  $("#form-cadastro").addEventListener("input", (e) => { e.target.classList.remove("invalido"); lerCadastro(); salvar(); renderRevisao(totais()); });
  $("#cnpj").addEventListener("input", (e) => { if (soDig(e.target.value).length === 14) buscarCnpj(); });
  $("#cnpj").addEventListener("blur", buscarCnpj);
  $("#cep").addEventListener("input", (e) => { if (soDig(e.target.value).length === 8) buscarCep(); });
  $("#telefone").addEventListener("blur", (e) => (e.target.value = fmtFone(e.target.value)));
  $("#cidade").addEventListener("change", () => { sincronizarCidade(); renderPedido(); });
  $("#op-frete").addEventListener("change", (e) => { S.frete = e.target.value; salvar(); renderPedido(); });
  $("#cidade-frete").addEventListener("change", (e) => { S.cidadeFrete = e.target.value; e.target.classList.remove("invalido"); salvar(); renderPedido(); });
  $("#op-pag").addEventListener("change", (e) => { S.pagamento = e.target.value; salvar(); renderPedido(); });
  $("#btn-enviar").addEventListener("click", () => enviar("email"));
  $("#btn-enviar-whats").addEventListener("click", () => enviar("whatsapp"));
  $("#btn-imprimir").addEventListener("click", () => { lerCadastro(); renderImpressao(); print(); });
  $("#ok-imprimir").addEventListener("click", () => { renderImpressao(ULTIMO); print(); });
  $("#ok-novo").addEventListener("click", () => location.reload());
  $("#btn-ir").addEventListener("click", (e) => { const p = e.target.dataset.prox; if (p) irPara(p); else $(".envio-opcoes").scrollIntoView({ behavior: "smooth", block: "center" }); });
  $("#mob-ver").addEventListener("click", () => $("#resumo").scrollIntoView({ behavior: "smooth" }));
  $$(".etapas li").forEach((li) => li.addEventListener("click", () => irPara(li.dataset.etapa)));
  addEventListener("scroll", etapaAtual, { passive: true });
  const w = `https://wa.me/${CFG.contato.whatsapp}?text=${encodeURIComponent("Olá! Estou montando um pedido de revenda STRAHL e preciso de ajuda.")}`;
  $$(".js-whats").forEach((a) => { a.href = w; a.target = "_blank"; a.rel = "noopener"; });
}

async function iniciar() {
  const json = (u) => fetch(u).then((r) => { if (!r.ok) throw new Error(u); return r.json(); });
  try {
    const [cfg, dados] = await Promise.all([json("config.json"), json("data/produtos.json")]);
    CFG = cfg; TABELA = dados.tabela || cfg.tabela; PRODUTOS = dados.produtos;
  } catch (e) {
    document.body.insertAdjacentHTML("afterbegin", `<p style="padding:20px;background:#fee;color:#900">Não foi possível carregar o catálogo (${esc(e.message)}). Abra a página por um servidor (python3 -m http.server) e não direto pelo arquivo.</p>`);
    return;
  }
  indexar();
  PRODUTOS.forEach((p) => PROD.set(p.codigo, p));
  $$(".js-tabela").forEach((el) => (el.textContent = TABELA));
  $("#cidade-frete").innerHTML = `<option value="">Selecione…</option>` + CFG.frete.cidades.slice().sort((a, b) => a.nome.localeCompare(b.nome)).map((c) => `<option>${esc(c.nome)}</option>`).join("") + `<option value="outra">Outra cidade</option>`;
  restaurar();
  preencherCadastro();
  $("#cidade-frete").value = S.cidadeFrete || "";
  $$('#op-frete input').forEach((r) => (r.checked = r.value === S.frete));
  const pre = new URLSearchParams(location.search).get("q");
  if (pre) { S.q = pre; $("#q").value = pre; }
  ligar();
  renderBusca(); renderPedido(); etapaAtual();
}
iniciar();
