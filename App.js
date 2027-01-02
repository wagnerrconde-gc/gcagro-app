const { useState, useMemo, useEffect, useRef } = React;

// ─────────────────────────────────────────────────────────────────────────────
// FIREBASE — sincroniza dados de cotação em tempo real entre dispositivos
// ─────────────────────────────────────────────────────────────────────────────
const FIREBASE_CONFIG = {
  apiKey: "AIzaSyCGNQgHu045WiK7SvL-TgCY1hkrijMpzj4",
  authDomain: "gc-agro-app.firebaseapp.com",
  databaseURL: "https://gc-agro-app-default-rtdb.firebaseio.com",
  projectId: "gc-agro-app",
  storageBucket: "gc-agro-app.firebasestorage.app",
  messagingSenderId: "79130236395",
  appId: "1:79130236395:web:3619616a50ef448cb075ae"
};
let fbDb = null;
try {
  if (window.firebase && !firebase.apps.length) firebase.initializeApp(FIREBASE_CONFIG);
  if (window.firebase) fbDb = firebase.database();
} catch (e) { console.error("Firebase init falhou:", e); }

// Sincroniza um pedaço de estado com o Firebase Realtime Database.
// Escuta mudanças remotas (outro dispositivo) e também envia mudanças locais.
// Guarda o CONTEÚDO do último valor que veio do servidor (ou que subiu pra ele), não um
// "pule a próxima subida". Com o sinalizador de pular, uma alteração local que acontecesse na
// mesma rodada de render de um snapshot remoto era engolida: o React junta as duas mudanças,
// o efeito de subida roda UMA vez só, vê o sinalizador ligado e não enviava nada — a alteração
// ficava só naquele aparelho e sumia no snapshot seguinte. Era assim que compras lançadas pela
// Programação desapareciam de vez em quando (e, pior, a memória de "já lançada" subia normal,
// num nó separado, então o lançamento automático nunca recriava a compra perdida).
// Comparando o conteúdo, eco do próprio envio não sobe de novo, mas alteração local sempre sobe.
// Junta três versões de uma lista de registros (cada um com id): a última que este aparelho
// recebeu do servidor (base), a deste aparelho agora (local) e a que está no servidor (remoto).
// Só o que ESTE aparelho mudou desde a base é aplicado por cima do servidor: registro que outro
// aparelho criou continua, registro que este apagou sai, registro que só o outro mexeu fica com
// a versão do outro. Sem isso, um aparelho com a lista velha (celular que ficou sem sinal na
// fazenda, aba esquecida aberta) gravava a lista inteira por cima e as compras novas sumiam.
function chaveRegistroSync(r) { return r && (r.id || ("sem-id|" + JSON.stringify(r))); }
function mesclarListaPorId(base, local, remoto) {
  const lista = x => (Array.isArray(x) ? x : Object.values(x||{})).filter(Boolean);
  const mapa = x => new Map(lista(x).map(r => [chaveRegistroSync(r), r]));
  const B = mapa(base), L = mapa(local), R = mapa(remoto);
  const igual = (a,b) => JSON.stringify(a) === JSON.stringify(b);
  const out = [];
  const vistos = new Set();
  lista(remoto).forEach(r => {
    const k = chaveRegistroSync(r); vistos.add(k);
    if (L.has(k)) {
      const l = L.get(k);
      // este aparelho não mexeu nele desde a base -> vale a versão do servidor
      out.push(B.has(k) && igual(l, B.get(k)) ? r : l);
    } else if (!B.has(k)) {
      out.push(r);                     // criado em outro aparelho: fica
    }                                  // estava na base e sumiu daqui: apagado aqui, sai
  });
  lista(local).forEach(l => {
    const k = chaveRegistroSync(l);
    if (vistos.has(k)) return;
    // não está no servidor: novo deste aparelho fica; se já estava na base e não mudou,
    // foi apagado em outro aparelho e sai junto
    if (!B.has(k) || !igual(l, B.get(k))) out.push(l);
  });
  return out;
}
// Trava contra apagar compras em massa por engano. Uma janela ou navegador com a lista velha
// guardada (ex: aberta dias atrás) podia gravar essa lista por cima e sumir com dezenas de
// compras. Agora uma gravação que tiraria mais de LIMITE_APAGAR_COMPRAS compras do servidor de
// uma vez é recusada — a não ser que venha de uma ação em que eu confirmei apagar em massa
// (restaurar ponto de retorno, Relançar, importar backup), que liberam a trava por uns segundos.
const LIMITE_APAGAR_COMPRAS = 2;
// Lugar das compras no servidor. Mudou de "gcagro/compras" pra "gcagro/compras_v2" em 25/10/2026:
// uma janela aberta desde antes das correções, ainda rodando o código velho, continuava gravando
// a lista velha dela por cima em "gcagro/compras" — e o código velho não tem as travas novas.
// Trocando o lugar, essa janela grava num canto que ninguém mais lê. O lugar antigo vira só mais
// uma fonte pra "Procurar compras sumidas".
const PATH_COMPRAS = "gcagro/compras_v2";
const PATH_COMPRAS_ANTIGO = "gcagro/compras";
let liberaApagarComprasAte = 0;
function liberarApagarCompras() { liberaApagarComprasAte = Date.now() + 20000; }
// Decide o que a transação grava: a lista juntada, ou nada (undefined) se ela tiraria do
// servidor mais registros que o limite de uma vez só, fora de uma ação liberada.
function decidirGravacaoLista(base, local, remoto, limite, liberado) {
  if (remoto == null) return { valor: local, saem: 0 };
  const junto = mesclarListaPorId(base, local, remoto);
  if (limite == null || liberado) return { valor: junto, saem: 0 };
  const ficam = new Set(junto.map(chaveRegistroSync));
  const saem = (Array.isArray(remoto) ? remoto : Object.values(remoto)).filter(r => r && !ficam.has(chaveRegistroSync(r))).length;
  return saem > limite ? { valor: undefined, saem } : { valor: junto, saem: 0 };
}
function useFirebaseSync(path, value, setValue, opcoes) {
  const mesclar = !!(opcoes && opcoes.mesclarPorId);
  const ready = useRef(false);
  const ultimoSincronizado = useRef(undefined);
  const base = useRef(undefined);
  useEffect(() => {
    if (!fbDb || !path) return;
    const ref = fbDb.ref(path);
    const cb = ref.on("value", snap => {
      if (snap.exists()) {
        const remoto = snap.val();
        ultimoSincronizado.current = JSON.stringify(remoto);
        base.current = remoto;
        setValue(remoto);
      } else if (!ready.current) {
        const juntarCom = opcoes && opcoes.criarJuntandoCom;
        if (juntarCom) {
          // Lugar novo ainda vazio: nasce com a lista do lugar antigo JUNTO com a deste aparelho
          // (por id, sem perder nenhuma), e não só com a deste aparelho.
          fbDb.ref(juntarCom).once("value").then(antigo => {
            const lista = x => (Array.isArray(x) ? x : Object.values(x||{})).filter(Boolean);
            const porId = new Map(lista(antigo.val()).map(r => [chaveRegistroSync(r), r]));
            lista(value).forEach(r => porId.set(chaveRegistroSync(r), r));
            const junto = [...porId.values()];
            return ref.transaction(atual => atual == null ? junto : undefined);
          }).catch(err => console.error("Firebase seed falhou:", err));
          return;   // ready fica pra quando o valor criado chegar pelo próprio listener
        }
        ultimoSincronizado.current = JSON.stringify(value);
        ref.set(value).catch(err => console.error("Firebase seed falhou:", err));
      }
      ready.current = true;
    }, err => console.error("Firebase listen falhou:", err));
    return () => ref.off("value", cb);
    // eslint-disable-next-line
  }, [path]);
  useEffect(() => {
    if (!fbDb || !path || !ready.current) return;
    const atual = JSON.stringify(value);
    if (atual === ultimoSincronizado.current) return;
    ultimoSincronizado.current = atual;
    const ref = fbDb.ref(path);
    if (mesclar && typeof ref.transaction === "function") {
      const baseAgora = base.current;
      // A transação roda de novo sozinha com o valor real do servidor se o que este aparelho
      // tinha em cache estiver velho — é isso que protege contra a gravação atrasada.
      const limite = opcoes && opcoes.limiteApagar;
      let bloqueou = 0;
      ref.transaction(remoto => {
        const d = decidirGravacaoLista(baseAgora, value, remoto, limite, Date.now() <= liberaApagarComprasAte);
        bloqueou = d.saem;
        return d.valor;   // undefined = cancela a gravação
      }).then(res => {
        if (!bloqueou || !res || res.committed) return;
        // Este aparelho estava com a lista velha: não grava nada e volta a mostrar a do servidor.
        const doServidor = res.snapshot && res.snapshot.val();
        if (doServidor != null) {
          ultimoSincronizado.current = JSON.stringify(doServidor);
          base.current = doServidor;
          setValue(doServidor);
        }
        console.warn(`Gravação de ${path} recusada: tiraria ${bloqueou} registro(s) do servidor de uma vez.`);
        try { window.alert(`Esta janela do GC Agro estava com uma lista de compras desatualizada e ia apagar ${bloqueou} compra(s) do servidor.\n\nNada foi apagado — a lista certa foi recarregada do servidor.`); } catch(e) {}
      }).catch(err => console.error("Firebase transação falhou:", err));
      return;
    }
    ref.set(value).catch(err => console.error("Firebase set falhou:", err));
    // eslint-disable-next-line
  }, [value, path]);
}

// ─────────────────────────────────────────────────────────────────────────────
// STORAGE KEYS
// ─────────────────────────────────────────────────────────────────────────────
const KEY_PROG       = "gcagro_prog_v2";
const KEY_COTACAO    = "gcagro_cotacao_v2";
const KEY_SAFRAS     = "gcagro_safras_v2";
const KEY_COLHEITA   = "gcagro_colheita_v2";
const KEY_PLANEJAMENTO = "gcagro_planejamento_v1";
const KEY_COMPRAS = "gcagro_compras_v1";
// Chaves de origem já lançadas em Compras pela Programação. Sem essa memória, apagar um
// lançamento automático não adiantava: no instante seguinte ele era recriado, porque o produto
// continua comprado na Programação. Apagado fica apagado.
const KEY_COMPRAS_PROG = "gcagro_compras_prog_lancadas_v1";
const KEY_VENDAS = "gcagro_vendas_v1";
const KEY_FINANCEIRO = "gcagro_financeiro_v1";
const KEY_COMISSAO_ADIANT = "gcagro_comissao_adiant_v1";
const KEY_COMISSAO_COM = "gcagro_comissao_com_v1";
const KEY_COMISSAO_GERENTE = "gcagro_comissao_gerente_v1";
const KEY_CHUVA = "gcagro_chuva_v1";
const KEY_ESTOQUE_PECAS = "gcagro_estoque_pecas_v1";
const KEY_ESTOQUE_INSUMOS = "gcagro_estoque_insumos_v1";
const KEY_PROG_MOBILE_VIEW = "gcagro_prog_mobile_view_v1";
// Catálogo de referência (ex: a lista do Agrofit com os produtos registrados no Brasil e seus
// ingredientes ativos), usado só pra consulta: preencher o I.A. de um produto da Programação sem
// eu ter que digitar. Fica só no aparelho (localStorage), fora do Firebase — são milhares de
// linhas que nunca mudam, não faz sentido trafegar isso na sincronização a cada carregamento.
const KEY_CATALOGO_IA = "gcagro_catalogo_ia_v1";
// Pontos de retorno gravados ANTES de cada operação que apaga ou sobrescreve em massa. Como a
// sincronização é instantânea, um clique errado num "limpar" ou num "substituir" se espalha pra
// todos os aparelhos na hora e o único caminho de volta seria um backup manual antigo. Guarda só
// as fatias que a operação mexe (não o app inteiro), pra caber no armazenamento do navegador.
const KEY_SNAPSHOTS = "gcagro_snapshots_v1";
// Ao abrir esta versão, antes de qualquer sincronização, cada aparelho/navegador manda uma cópia
// das compras que ele tinha guardadas (e dos pontos de retorno com compras) pra um canto separado
// do servidor (gcagro/recuperacao). Não mexe nos dados vivos: só vira mais uma fonte pro
// "Procurar compras sumidas". Serve pra resgatar compras que só ficaram guardadas num celular ou
// num outro navegador — que, ao sincronizar, teriam essa cópia trocada pela do servidor.
// Uma vez por aparelho.
(function enviarCopiaLocalDasCompras() {
  const marca = "gcagro_copia_recuperacao_enviada_2510";
  try {
    if (!fbDb || localStorage.getItem(marca)) return;
    const ler = k => { try { return JSON.parse(localStorage.getItem(k) || "null"); } catch (e) { return null; } };
    const compras = ler(KEY_COMPRAS);
    const pontos = (ler(KEY_SNAPSHOTS) || []).filter(x => x && x.fatias && x.fatias.compras)
      .map(x => ({ descricao: x.descricao || "", quando: x.quando || "", compras: x.fatias.compras }));
    const tem = Array.isArray(compras) ? compras.length : (compras && Object.keys(compras).length);
    if (!tem && !pontos.length) { localStorage.setItem(marca, "1"); return; }
    const ua = navigator.userAgent || "";
    const aparelho = (/iPhone|iPad/.test(ua) ? "iPhone/iPad" : /Android/.test(ua) ? "Android" : /Windows/.test(ua) ? "Windows" : /Mac/.test(ua) ? "Mac" : "aparelho")
      + " · " + (/Edg\//.test(ua) ? "Edge" : /Firefox\//.test(ua) ? "Firefox" : /Chrome\//.test(ua) ? "Chrome" : /Safari\//.test(ua) ? "Safari" : "navegador")
      + (window.matchMedia && window.matchMedia("(display-mode: standalone)").matches ? " (app instalado)" : "");
    const id = new Date().toISOString().replace(/[^0-9]/g, "").slice(0, 14) + "_" + Math.random().toString(36).slice(2, 7);
    fbDb.ref("gcagro/recuperacao/" + id).set({ aparelho, enviadoEm: new Date().toISOString(), compras: compras || [], pontos })
      .then(() => { try { localStorage.setItem(marca, "1"); } catch (e) {} })
      .catch(err => console.error("Cópia de recuperação não foi enviada:", err));
  } catch (e) { console.error("Cópia de recuperação falhou:", e); }
})();
const MAX_SNAPSHOTS = 12;
// Quando foi a última vez que levei uma cópia pra fora do app (o arquivo .json baixado) e a última
// cópia automática gravada no servidor. Uma protege contra erro meu, a outra contra perder o
// aparelho — por isso as duas existem.
const KEY_ULTIMO_DOWNLOAD = "gcagro_ultimo_download_backup_v1";
const KEY_ULTIMA_COPIA_FB = "gcagro_ultima_copia_servidor_v1";
const DIAS_COPIA_AUTOMATICA = 7;
const DIAS_LEMBRETE_DOWNLOAD = 15;
const MAX_COPIAS_SERVIDOR = 8;
function diasDesde(iso) {
  if (!iso) return Infinity;
  const t = new Date(iso).getTime();
  if (!t) return Infinity;
  return (Date.now() - t) / 86400000;
}

// Estoque de Insumos: grupos e cor de cada um (badge nas tabelas)
const GRUPOS_ESTOQUE_INSUMOS = ["Defensivos","Adubos","Foliares","Sementes"];
const COR_GRUPO_ESTOQUE = { Defensivos:"#8c3a3a", Adubos:"#6b5847", Foliares:"#3f6b46", Sementes:"#8a6d1f" };
const COR_GRUPO_BG = { Defensivos:"#f3e9e9", Adubos:"#efe9e2", Foliares:"#e9efe9", Sementes:"#f3efe0" };
const UNIDADES_ESTOQUE_INSUMOS = ["L","KG","TN","sc","doses","un"];
const KEY_AREAS = "gcagro_areas_v1";
const KEY_CICLOS = "gcagro_ciclos_v1";
const KEY_NOTAS_FISCAIS = "gcagro_notas_fiscais_v1";
const KEY_APLICACOES = "gcagro_aplicacoes_v1";
const KEY_MOVIMENTACOES_ESTOQUE = "gcagro_movimentacoes_estoque_v1";
const CULTURAS_CICLO = ["Soja","Milho","Feijão","Sorgo","Trigo","Algodão","Outra"];

// ─────────────────────────────────────────────────────────────────────────────
// KML — cálculo de área (ha) de talhões enviados como arquivo .kml
// ─────────────────────────────────────────────────────────────────────────────
// Área geodésica aproximada de um polígono lat/lon (fórmula padrão de excesso esférico,
// boa o bastante pra talhões de fazenda — não serve pra polígonos muito grandes).
function areaPoligonoHa(pontosLonLat) {
  const R = 6378137; // raio médio da Terra, em metros
  const rad = d => d * Math.PI / 180;
  let area = 0;
  const n = pontosLonLat.length;
  for (let i = 0; i < n; i++) {
    const [lon1, lat1] = pontosLonLat[i];
    const [lon2, lat2] = pontosLonLat[(i + 1) % n];
    area += rad(lon2 - lon1) * (2 + Math.sin(rad(lat1)) + Math.sin(rad(lat2)));
  }
  return Math.abs(area * R * R / 2) / 10000; // m² → ha
}
// Extrai polígonos (Placemarks) de um KML e retorna [{nome, areaHa}, ...].
// Não desconta "buracos" (innerBoundaryIs) — soma todas as coordinates de cada Placemark.
function parseKML(xmlText) {
  const dom = new DOMParser().parseFromString(xmlText, "text/xml");
  if (dom.getElementsByTagName("parsererror").length) throw new Error("XML inválido");
  const placemarks = Array.from(dom.getElementsByTagName("Placemark"));
  const talhoes = [];
  placemarks.forEach((pm, idx) => {
    const nameEl = pm.getElementsByTagName("name")[0];
    const nome = nameEl ? nameEl.textContent.trim() : "";
    const coordsEls = Array.from(pm.getElementsByTagName("coordinates"));
    let areaHa = 0;
    coordsEls.forEach(ce => {
      const pts = ce.textContent.trim().split(/\s+/).map(p => {
        const [lon, lat] = p.split(",").map(Number);
        return [lon, lat];
      }).filter(p => Number.isFinite(p[0]) && Number.isFinite(p[1]));
      if (pts.length >= 3) areaHa += areaPoligonoHa(pts);
    });
    if (areaHa > 0) talhoes.push({ nome: nome || `Talhão ${idx + 1}`, areaHa });
  });
  return talhoes;
}

// ─────────────────────────────────────────────────────────────────────────────
// FORNECEDORES
// ─────────────────────────────────────────────────────────────────────────────
function genToken(nome) {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let t = (nome||"XX").substring(0,2).toUpperCase()+"-";
  for (let i=0;i<4;i++) t += chars[Math.floor(Math.random()*chars.length)];
  return t;
}
function migrateFornecedores(list) {
  return (list||[]).map(f => typeof f === "string" ? {nome:f, telefone:"", token:genToken(f)} : f);
}
const FORN_INSUMOS_INICIAL = ["Trisolo","Agrocerrado","Terrena","Tchê","AgroBrasil","Valoriza","Coagril","Protec"].map(nome=>({nome,telefone:"",token:genToken(nome)}));
const FORN_ADUBACAO_INICIAL = ["Yara","ADM","Calcário Noroeste","Agro Brasil","Plano Agronegócios","Valoriza","Produttiva","Nascente"].map(nome=>({nome,telefone:"",token:genToken(nome)}));
const FORN_COLORS  = ["#1565C0","#2E7D32","#B71C1C","#6A1B9A","#E65100","#00695C","#37474F","#4E342E"];

// Link de convite mandado por WhatsApp pro fornecedor preencher preço sozinho, sem precisar de
// senha de dono (que dá acesso a Compras/Financeiro/etc.) — o token na URL já é a credencial dele,
// só pra aquela cotação específica (safra+tipo). Lido direto da query string, sem biblioteca de rota.
function parseFornecedorLink() {
  try {
    const params = new URLSearchParams(window.location.search);
    const token = (params.get("token")||"").trim();
    const safra = params.get("safra");
    const tipo = params.get("tipo");
    if (!token || !["verao","inv"].includes(safra) || !["adub","sem","ins"].includes(tipo)) return null;
    return { token, safra, tipo };
  } catch { return null; }
}

const ADMIN_PASSWORD = "GCagro26#";

// Telas liberadas pro papel "equipe" (chefe de equipe / funcionário) — todo o resto
// (financeiro, vendas, cotação, programação, planejamento, safras...) é só do dono.
const EQUIPE_VIEWS = ["pecas","insumos"];
function loadRole() { try { return localStorage.getItem("gcagro_role"); } catch { return null; } }
function saveRole(role) { try { role ? localStorage.setItem("gcagro_role", role) : localStorage.removeItem("gcagro_role"); } catch {} }

// ─────────────────────────────────────────────────────────────────────────────
// COLORS & ICONS
// ─────────────────────────────────────────────────────────────────────────────
// Extrai os nomes de revenda de um campo "fornecedor" de Compras — que pode ser um nome
// simples (lançamento manual) ou uma combinação tipo "Yara (30 dias) + Valoriza (à vista)"
// (quando a cotação foi fechada dividida entre fornecedores).
function revendasDoFornecedor(str) {
  return (str||"").split(" + ").map(s=>s.replace(/\s*\([^)]*\)\s*$/,"").trim()).filter(Boolean);
}
// Normaliza nome de produto pra comparar Compras (digitado à mão) com Programação de forma
// tolerante: ignora acento, maiúscula/minúscula e espaços extras — mas não mexe em pontuação
// como "/" ou "-", que às vezes distingue produtos diferentes de propósito.
// Carimbo da versão publicada. Aparece ao lado do nome do app, pequeno. Serve pra saber, olhando
// a tela, se o navegador já pegou a versão nova — sem isso qualquer "não mudou nada aqui" vira
// adivinhação entre bug de verdade e página velha em cache. Atualizar a cada publicação.
const VERSAO_APP = "02/01 · 1";
// O acento pode vir de dois jeitos: "é" numa letra só, ou "e" + acento separado (comum em texto
// colado de PDF ou do celular). Na tela são idênticos, mas sem o normalize("NFD") o segundo
// jeito não era reconhecido e o mesmo produto aparecia duas vezes ("Sulfato de Magnésio").
function normalizarNome(str) {
  return String(str||"").normalize("NFD").replace(/[\u0300-\u036f]/g,"").trim().toLowerCase()
    .replace(/[áàâãä]/g,"a").replace(/[éèêë]/g,"e").replace(/[íìîï]/g,"i")
    .replace(/[óòôõö]/g,"o").replace(/[úùûü]/g,"u").replace(/ç/g,"c").replace(/ñ/g,"n")
    .replace(/\s+/g," ");
}
// Chave usada pra juntar o MESMO produto numa linha só na cotação/compra, mesmo repetido em
// culturas e categorias diferentes. Além de ignorar acento/maiúscula/espaço (normalizarNome),
// trata o padrão "A / B" (dois produtos equivalentes na mesma linha): ignora o espaçamento em
// volta da barra e a ordem das partes — "Prêmio / Shenzi", "Premio/Shenzi" e "Shenzi / Prêmio"
// contam como o mesmo item.
function chaveProduto(nome) {
  const partes = normalizarNome(nome).split("/").map(s=>s.trim()).filter(Boolean);
  return partes.length>1 ? partes.sort().join("/") : normalizarNome(nome);
}
// Link de busca pro Ingrediente Ativo de um produto na hora de cadastrar — não dá pra consultar o
// Agrofit ao vivo de dentro do app (base de dados gigante, sem servidor por trás), então abre uma
// busca já pronta numa aba nova pra conferir e colar o resultado de volta no campo.
function agrofitSearchUrl(nome) {
  return "https://www.google.com/search?q=" + encodeURIComponent((nome||"produto agrícola").trim()+" ingrediente ativo agrofit");
}
// Normaliza nome de lote pra casar planilhas de terceiros (consultoria, grupo de compras) com
// os nomes já cadastrados no Planejamento — trata "Pivô"/"Pivot"/"PC" e "Sequeiro"/"Seq" como
// a mesma coisa, e ignora a palavra "Lote".
function normalizarLote(str) {
  return normalizarNome(str)
    .replace(/\blote\b/g,"")
    .replace(/\bpivot\b|\bpivo\b/g,"pc")
    .replace(/\bsequeiro\b/g,"seq")
    .replace(/\s+/g," ").trim();
}
// Classifica uma compra de semente por cultura a partir do nome do produto, seguindo a
// convenção do usuário: só prefixa o nome com a cultura quando NÃO é Soja (ex: "Milho AS 1868");
// sem prefixo reconhecido, cai em Soja por padrão. Usado tanto pra atualizar o custo na
// Programação quanto pra exibir a média de preço por cultura em Compras.
function classificarCulturaSemente(produto, culturas) {
  const nome = normalizarNome(produto);
  const porPrefixo = culturas.find(c => { const cn = normalizarNome(c); return nome===cn || nome.startsWith(cn+" "); });
  if (porPrefixo) return porPrefixo;
  return culturas.includes("Soja") ? "Soja" : null;
}
// Área que vale pro custo de semente por hectare: a das linhas da categoria Sementes da
// Programação (área de plantio comercial), NÃO a do cabeçalho da cultura. No milho, por exemplo, o
// cabeçalho tem 293 ha mas só 252 ha são de milho comercial — o resto é campo de semente, onde a
// semente não é comprada. É a mesma área que a Programação usa no R$/ha da linha de Sementes; se
// as duas contas usarem áreas diferentes, o mesmo custo aparece diferente em cada tela.
// Soma as áreas DISTINTAS das linhas: duas variedades lançadas com a mesma área são o mesmo talhão
// (não dobra), e uma área dividida em duas linhas (150 + 102) soma de verdade. Sem linha de
// Sementes com área, cai na área do cabeçalho.
function areaSementesCultura(cultura, dProg) {
  const cat = ((dProg||{})[cultura]?.categories||[]).find(c => c.name === "Sementes");
  const areas = (cat?.products||[]).map(p => p.area||0).filter(a => a > 0);
  const soma = [...new Set(areas)].reduce((s,a)=>s+a, 0);
  return soma > 0 ? soma : ((dProg||{})[cultura]?.area || 0);
}
function hexA(hex, alpha) {
  const h = hex.replace("#","");
  const r = parseInt(h.substring(0,2),16), g = parseInt(h.substring(2,4),16), b = parseInt(h.substring(4,6),16);
  return `rgba(${r},${g},${b},${alpha})`;
}

// Ícones do Dashboard: traço fino monocromático (em vez de emoji), no padrão de painéis corporativos.
const ICON_PATHS = {
  sprout: <>
    <path d="M10 17V9"/>
    <path d="M10 9C7.5 9 6 7.2 6 5C8.2 5 10 6.5 10 9Z"/>
    <path d="M10 9C12.5 9 14 7.2 14 5C11.8 5 10 6.5 10 9Z"/>
  </>,
  wheat: <>
    <path d="M10 17V4"/>
    <path d="M10 6.5L7 4.8M10 6.5L13 4.8M10 9.5L7 7.8M10 9.5L13 7.8M10 12.5L7 10.8M10 12.5L13 10.8"/>
  </>,
  map: <>
    <path d="M4 6.3L8 4.5L12 6.3L16 4.5V15.3L12 17.1L8 15.3L4 17.1V6.3Z"/>
    <path d="M8 4.5V15.3M12 6.3V17.1"/>
  </>,
  trend: <>
    <path d="M4 14L8.2 9.2L11.2 12L16 6"/>
    <path d="M12 6H16V10"/>
  </>,
  cart: <>
    <path d="M3.5 4.5H5.3L7.6 13H15L17 7.2H6.7"/>
    <circle cx="8.4" cy="16" r="1.3"/>
    <circle cx="14.2" cy="16" r="1.3"/>
  </>,
  chart: <>
    <path d="M4 17H16"/>
    <path d="M6.5 17V11M10 17V5.5M13.5 17V13"/>
  </>,
  percent: <>
    <circle cx="6.5" cy="6.5" r="2"/>
    <circle cx="13.5" cy="13.5" r="2"/>
    <path d="M15 5L5 15"/>
  </>,
  drop: <path d="M10 3.2C10 3.2 4.8 10.3 4.8 13.7C4.8 16.6 7.1 18.5 10 18.5C12.9 18.5 15.2 16.6 15.2 13.7C15.2 10.3 10 3.2 10 3.2Z"/>,
  users: <>
    <circle cx="7.3" cy="7" r="2.6"/>
    <circle cx="14.2" cy="8.2" r="2.1"/>
    <path d="M3 16.5C3 13.2 5 11.5 7.3 11.5C9.6 11.5 11.4 13 11.6 15"/>
    <path d="M12.2 16.5C12.2 13.9 13.5 12.3 15 12.3C16.8 12.3 17.8 14.3 17.8 16.5"/>
  </>,
  folder: <path d="M3 6H8.2L9.7 8H17V16H3V6Z"/>,
  save: <>
    <path d="M10 4.5V13"/>
    <path d="M6.5 9.8L10 13.3L13.5 9.8"/>
    <path d="M4 13.5V16.5H16V13.5"/>
  </>,
  crop: <>
    <path d="M4 8V4H8"/>
    <path d="M12 4H16V8"/>
    <path d="M16 12V16H12"/>
    <path d="M8 16H4V12"/>
  </>,
  coin: <>
    <circle cx="10" cy="10" r="7"/>
    <path d="M10 5.5V14.5"/>
    <path d="M12.3 7.6C12.1 6.6 11.1 6 10 6C8.7 6 7.5 6.7 7.5 7.9C7.5 10.3 12.5 9.2 12.5 12.1C12.5 13.4 11.3 14 10 14C8.9 14 7.9 13.5 7.7 12.5"/>
  </>,
  grid: <>
    <rect x="3.5" y="3.5" width="6" height="6" rx="1"/>
    <rect x="10.5" y="3.5" width="6" height="6" rx="1"/>
    <rect x="3.5" y="10.5" width="6" height="6" rx="1"/>
    <rect x="10.5" y="10.5" width="6" height="6" rx="1"/>
  </>,
  bolt: <>
    <path d="M10 3L16 6.5V13.5L10 17L4 13.5V6.5L10 3Z"/>
    <circle cx="10" cy="10" r="2.3"/>
  </>,
  flask: <>
    <path d="M8 3.5H12"/>
    <path d="M8.7 3.5V8.5L4.3 15.3C3.9 16 4.4 17 5.3 17H14.7C15.6 17 16.1 16 15.7 15.3L11.3 8.5V3.5"/>
    <path d="M6.3 12.5H13.7"/>
  </>,
};
function Icon({ name, size=17 }) {
  return (
    <svg viewBox="0 0 20 20" width={size} height={size}
      style={{stroke:"currentColor",fill:"none",strokeWidth:1.6,strokeLinecap:"round",strokeLinejoin:"round",display:"block",flexShrink:0}}>
      {ICON_PATHS[name]}
    </svg>
  );
}

const CULTURE_COLORS_VERAO = {
  Soja:   { bg:"#1a5c2e", light:"#e8f5e9", accent:"#2e7d32", badge:"#43a047" },
  Feijão: { bg:"#7b1c1c", light:"#fce4ec", accent:"#c62828", badge:"#e53935" },
  Milho:  { bg:"#5c4a00", light:"#fff8e1", accent:"#f57f17", badge:"#fbc02d" },
};
const CULTURE_COLORS_INVERNO = {
  Milho:         { bg:"#5c4a00", light:"#fff8e1", accent:"#f57f17", badge:"#fbc02d" },
  "Feijão Irrigado": { bg:"#7b1c1c", light:"#fce4ec", accent:"#c62828", badge:"#e53935" },
  Trigo:         { bg:"#4a3800", light:"#fff8e1", accent:"#b8860b", badge:"#daa520" },
  "Milho Irrigado":  { bg:"#1a4a5c", light:"#e3f2fd", accent:"#0277bd", badge:"#039be5" },
  "Milho Semente":   { bg:"#2e4a1a", light:"#f1f8e9", accent:"#558b2f", badge:"#7cb342" },
  "Milho Sequeiro":  { bg:"#4a2e00", light:"#fff3e0", accent:"#e65100", badge:"#fb8c00" },
  Sorgo:         { bg:"#3a1a5c", light:"#f3e5f5", accent:"#7b1fa2", badge:"#ab47bc" },
};
const CAT_ICONS = {
  "Adubação":"🌱","Sementes":"🌾","TS":"🧪","Kit Sulco":"🪱",
  "Herbicidas - Dessecação e Pós":"💧","Foliares":"🍃","Fungicidas":"🔬",
  "Inseticidas":"🛡️","Óleos / Adjuvantes":"🧴",
};
// Larguras fixas (px) por coluna da tabela de produtos da Programação — compartilhadas entre
// as tabelas de todas as categorias (Adubação, Sementes, TS...), que senão calculam a largura de
// cada coluna de forma independente (auto, baseada no próprio conteúdo) e ficam desalinhadas
// verticalmente entre si (ex: "Venc." de Sementes numa posição, "Venc." de TS em outra).
const PROG_COL_W = {
  "Produto":140,"I.A.":80,"Dose":45,"Kg semente/ha":100,"Área(ha)":65,"Qtd":45,"Unid.":48,
  "Fase":115,"Obs":85,"Ref.(R$)":72,"Compra(R$)":80,"Total":95,"R$/ha":70,"Revenda":95,"Venc.":85,"":58,
};
// Largura da tabela de produtos da Programação com TODAS as colunas possíveis (I.A., Dose e
// Kg semente/ha juntas, mesmo que nenhuma categoria mostre as três ao mesmo tempo) — usada como
// largura fixa em toda categoria, pra nenhuma tabela ficar mais estreita que as outras (a
// diferença de largura, quando a categoria não usa alguma dessas colunas, é absorvida pela
// coluna Obs, que só cresce em vez de sobrar espaço vazio na caixa).
const PROG_MAX_TABLE_WIDTH = ["Produto","I.A.","Dose","Kg semente/ha","Área(ha)","Qtd","Unid.","Fase","Obs","Ref.(R$)","Compra(R$)","Total","R$/ha","Revenda","Venc.",""]
  .reduce((s,h)=>s+PROG_COL_W[h],0);
// Mesmas proporções de PROG_COL_W, mas em porcentagem do total — a tabela usa isso (largura
// 100%) em vez de pixels fixos, pra sempre caber na largura da tela sem precisar de barra de
// rolagem, guardando a mesma proporção entre colunas de antes.
const PROG_COL_PCT = Object.fromEntries(Object.entries(PROG_COL_W).map(([h,w])=>[h, (w/PROG_MAX_TABLE_WIDTH*100)+"%"]));
// No celular, no modo tabela, as colunas voltam a ter largura em pixel (a tela é estreita demais
// pra porcentagem) e a rolagem é lateral. Produto e Obs ganham folga porque são as duas que a
// gente lê de verdade rodando lavoura.
const PROG_COL_W_MOBILE = { ...PROG_COL_W, "Produto":150, "Obs":150, "Fase":100, "Dose":70,
  "Área(ha)":70, "Qtd":78, "Total":115, "R$/ha":85, "Ref.(R$)":85, "Compra(R$)":90 };
// Igual ao PROG_MAX_TABLE_WIDTH: a folga de quem não tem I.A./Dose/Kg semente/ha vai toda pra
// coluna Obs, pra que TODA categoria tenha a mesma largura e as colunas fiquem alinhadas de uma
// categoria pra outra mesmo rolando pro lado.
const PROG_MAX_TABLE_WIDTH_MOBILE = ["Produto","I.A.","Dose","Kg semente/ha","Área(ha)","Qtd","Unid.","Fase","Obs","Ref.(R$)","Compra(R$)","Total","R$/ha","Revenda","Venc.",""]
  .reduce((s,h)=>s+PROG_COL_W_MOBILE[h],0);
// No celular a tabela de 16 colunas não cabe: numa tela de ~390px cada coluna fica com ~24px, os
// títulos se sobrepõem ("DOSEÁREA(HA)QTD") e o número transborda por cima do vizinho. Abaixo de
// PROG_MOBILE_BP cada produto vira um cartão com os campos empilhados, rotulados um por um — os
// mesmos campos editáveis, só que legíveis. Acima disso, a tabela continua igual.
// 900px: celular em qualquer orientação e tablet em pé (768/834) entram no modo cartão; notebook
// (a partir de 1024) e tablet deitado continuam com a tabela.
const PROG_MOBILE_BP = 900;
// Deitado, a partir dessa largura (celular na horizontal já passa disso), a Programação volta pra
// tabela completa, do mesmo jeito que aparece no computador.
const PROG_LANDSCAPE_MIN = 640;
const PROG_CAMPO_LABEL = {
  produto:"Produto", ingrediente_ativo:"Ingrediente ativo", dose:"Dose", kgHa:"Kg semente/ha",
  area:"Área (ha)", fase:"Fase", obs:"Observação", preco_unit:"Preço ref. (R$)",
  revenda:"Revenda", vencimento:"Vencimento",
};
function CampoCard({ label, wide, children }) {
  return (
    <div style={{gridColumn: wide?"1 / -1":"auto", minWidth:0}}>
      <div style={{fontSize:9,letterSpacing:0.6,textTransform:"uppercase",color:"var(--t-fg-9e9e9e, #9e9e9e)",marginBottom:3}}>{label}</div>
      <div style={{fontSize:13,color:"var(--t-fg-333333, #333)",overflowWrap:"break-word"}}>{children}</div>
    </div>
  );
}
// Categorias de Insumos/Defensivos (tudo que não é Adubação nem Sementes) e as que mostram
// coluna de Ingrediente Ativo na Cotação — só faz sentido pra defensivos de verdade.
const CATEGORIAS_INSUMOS = ["Herbicidas - Dessecação e Pós","Fungicidas","Inseticidas","Foliares","TS","Kit Sulco","Óleos / Adjuvantes"];
const CAT_IA = new Set(["Herbicidas - Dessecação e Pós","Fungicidas","Inseticidas"]);

const CATEGORIAS_COMPRA_PADRAO = ["Sementes Verão","Sementes Inverno","Adubação Verão","Adubação Inverno","Químicos Verão","Químicos Inverno"];
const CATEGORIA_COMPRA_ICONS = {
  "Sementes Verão":"🌾","Sementes Inverno":"🌾","Adubação Verão":"🌱","Adubação Inverno":"🌱",
  "Químicos Verão":"🧪","Químicos Inverno":"🧪",
};

// ─────────────────────────────────────────────────────────────────────────────
// HELPERS
// ─────────────────────────────────────────────────────────────────────────────
const fmt    = (n) => isNaN(n)||n==null?"R$ 0,00":Number(n).toLocaleString("pt-BR",{style:"currency",currency:"BRL"});
const fmtN   = (n,d=1) => Number(n).toLocaleString("pt-BR",{minimumFractionDigits:d,maximumFractionDigits:d});
const fmtC   = (v) => v==null||v===""?"—":`R$ ${Number(v).toLocaleString("pt-BR",{minimumFractionDigits:2,maximumFractionDigits:2})}`;
const fmtQtd = (v) => Number(v).toLocaleString("pt-BR",{minimumFractionDigits:1,maximumFractionDigits:1});
// Quantidade calculada (dose × área, ou a fórmula do TS): mostra o valor exato, com até 3 casas
// e sem zeros à toa (119,625 / 210,54 / 957). Com uma casa só, "0,125 × 957 ha" aparecia como
// 119,6 enquanto o Total usava 119,625 — quem conferia a conta pela tela achava uma diferença de
// R$ 113,25 num único produto e parecia erro de fórmula, quando era só o arredondamento da tela.
const fmtQtdExata = (n) => Number(n).toLocaleString("pt-BR",{minimumFractionDigits:0,maximumFractionDigits:3});
// Converte texto no padrão pt-BR (ex: "0,5", "R$ 4.530,00", "1.234,5") de volta pra número.
// Sem isso, parseFloat("0,5") retorna 0 — a vírgula corta o número, e o campo "volta a ser 0".
function parseNumBR(v) {
  if (v==null) return 0;
  let s = String(v).trim().replace(/R\$\s?/g,"").replace(/\s/g,"");
  if (!s) return 0;
  if (s.includes(",") && s.includes(".")) s = s.replace(/\./g,"").replace(",",".");
  else if (s.includes(",")) s = s.replace(",",".");
  const n = parseFloat(s);
  return isNaN(n) ? 0 : n;
}

// Aceita "dd/mm/aaaa" (padrão do app) e "aaaa-mm-dd" (ISO), pra gerar o lembrete de calendário.
// Aceita a data escrita de vários jeitos, porque é digitada à mão: "30/04/2027", "30/4/27",
// "30.04.2027", "30-04-2027", "30 / 04 / 2027", "2027-04-30", com texto em volta
// ("30/04/2027 (2ª parcela)"), e mês por extenso: "30 de abril de 2027", "abr/2027", "abril 27".
const MESES_ABREV_PT = ["jan","fev","mar","abr","mai","jun","jul","ago","set","out","nov","dez"];
function parseDataFlexivel(str) {
  if (!str) return null;
  const s = String(str).trim().toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  const ok = (y, mo, d) => { y = String(y); if (y.length===2) y = "20"+y; y=+y; mo=+mo; d=+d;
    return (mo>=1 && mo<=12 && d>=1 && d<=31 && y>=2000 && y<=2100) ? { y, m:mo, d } : null; };
  let m = s.match(/(?:^|[^\d])(\d{4})-(\d{1,2})-(\d{1,2})(?![\d])/);
  if (m) { const r = ok(m[1], m[2], m[3]); if (r) return r; }
  m = s.match(/(?:^|[^\d])(\d{1,2})\s*[\/.\-]\s*(\d{1,2})\s*[\/.\-]\s*(\d{4}|\d{2})(?![\d])/);
  if (m) { const r = ok(m[3], m[2], m[1]); if (r) return r; }
  m = s.match(/(?:(\d{1,2})\s*(?:de\s*)?)?(jan|fev|mar|abr|mai|jun|jul|ago|set|out|nov|dez)[a-z]*\.?\s*(?:de\s*|\/|-)?\s*(\d{4}|\d{2})(?![\d])/);
  if (m) { const r = ok(m[3], MESES_ABREV_PT.indexOf(m[2])+1, m[1]||1); if (r) return r; }
  return null;
}
function pad2(n) { return String(n).padStart(2,"0"); }
function escapeICS(s) { return String(s||"").replace(/\\/g,"\\\\").replace(/\n/g,"\\n").replace(/,/g,"\\,").replace(/;/g,"\\;"); }
// Gera um evento de calendário (.ics) pro dia do pagamento de uma venda — o alarme roda no
// próprio app de calendário do celular (Google Agenda/Apple Calendar), sem precisar de servidor.
function gerarICSVenda(v) {
  const dt = parseDataFlexivel(v.dataPagamento);
  if (!dt) { window.alert("Preencha a Data de Pagamento num formato válido (ex: 30/07/2026) antes de gerar o lembrete."); return; }
  const dtStart = `${dt.y}${pad2(dt.m)}${pad2(dt.d)}`;
  const fimObj = new Date(dt.y, dt.m-1, dt.d+1);
  const dtEnd = `${fimObj.getFullYear()}${pad2(fimObj.getMonth()+1)}${pad2(fimObj.getDate())}`;
  const now = new Date();
  const dtStamp = `${now.getUTCFullYear()}${pad2(now.getUTCMonth()+1)}${pad2(now.getUTCDate())}T${pad2(now.getUTCHours())}${pad2(now.getUTCMinutes())}${pad2(now.getUTCSeconds())}Z`;
  const total = (v.qtd||0)*(v.preco||0);
  const summary = `💰 Recebimento ${v.cultura||""} — ${v.comprador||"comprador"}`;
  const desc = `Venda de ${fmtN(v.qtd,1)} ${v.unidade||""} de ${v.cultura||""} a ${fmt(v.preco)}/${v.unidade||"unid."}. Total: ${fmt(total)}.${v.obs?" Obs: "+v.obs:""}`;
  const ics = [
    "BEGIN:VCALENDAR","VERSION:2.0","PRODID:-//GC Agro//Vendas//PT","CALSCALE:GREGORIAN",
    "BEGIN:VEVENT",
    `UID:${v.id}@gcagro`,
    `DTSTAMP:${dtStamp}`,
    `DTSTART;VALUE=DATE:${dtStart}`,
    `DTEND;VALUE=DATE:${dtEnd}`,
    `SUMMARY:${escapeICS(summary)}`,
    `DESCRIPTION:${escapeICS(desc)}`,
    "BEGIN:VALARM","ACTION:DISPLAY","DESCRIPTION:Lembrete de pagamento — GC Agro","TRIGGER:-PT0M","END:VALARM",
    "END:VEVENT","END:VCALENDAR",
  ].join("\r\n");
  const blob = new Blob([ics], { type:"text/calendar;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url; a.download = `pagamento-${(v.comprador||"venda").replace(/[^a-z0-9]+/gi,"-")}-${dtStart}.ics`;
  document.body.appendChild(a); a.click(); document.body.removeChild(a);
  setTimeout(()=>URL.revokeObjectURL(url), 2000);
}

// Quantidade de produto de Tratamento de Sementes (TS): dose é por 100kg de semente.
// Fórmula recuperada do app antigo: qtd = dose × (kg de semente/ha, do produto ou da cultura) × área ÷ 100.
function calcQtdTS(p, culture) {
  const kgHaVal = parseFloat(p.kgHa || (culture&&culture.kgSemente) || 0);
  return p.dose > 0 ? p.dose * kgHaVal * p.area / 100 : kgHaVal * p.area / 100;
}
// Preço que vale pro custo: SÓ o de compra. Produto ainda não comprado não entra no custo — a
// Programação mostra o que foi efetivamente gasto, não o previsto. O preço de referência nunca
// entra nessa conta: ele existe pra comparar com o que foi pago (ao abrir uma safra nova o preço
// de compra é zerado e o de referência é mantido, então ele vira o preço do ano anterior).
// Uma única função pros dois lados — o Total de cada linha e os somatórios de
// categoria/Insumos-ha/Resumos — pra os dois cálculos não voltarem a divergir.
function precoEfetivo(p) { return p.preco_compra || 0; }
// Área de cada cultura = soma dos lotes do Plano de Campo com aquela cultura (só lote com área).
function areasPorCulturaDoPlano(planRows) {
  const m = {};
  (planRows||[]).forEach(r => { const a = Number(r && r.area)||0; if (a > 0 && r.cultura) m[r.cultura] = (m[r.cultura]||0) + a; });
  Object.keys(m).forEach(k => { m[k] = Math.round(m[k]*100)/100; });
  return m;
}
// Área que o Dashboard/Resumo mostra: a do Plano de Campo quando a cultura tem lote lá; cultura que
// já esteve no Plano e ficou sem lote = 0; cultura que nunca foi pro Plano = a digitada na Programação.
// A Programação NÃO muda sozinha (é dela que sai a lista de compras): lá aparece "Usar área do Plano".
function areaDoPlanoOuNull(nome, c, areasPlano) {
  if (areasPlano && areasPlano[nome] > 0) return areasPlano[nome];
  if (c && (c.noPlano || c.areaDoPlano)) return 0;
  return null;
}
function areaResumoCultura(nome, c, areasPlano) {
  const a = areaDoPlanoOuNull(nome, c, areasPlano);
  return a != null ? a : (Number(c && c.area) || 0);
}
// Muda a área da cultura e a dos produtos que seguiam a área dela (produto ajustado à mão fica).
function culturaComAreaGC(c, nova) {
  const antiga = Number(c.area)||0;
  return { ...c, area: nova, categories: (c.categories||[]).map(cat => ({ ...cat, products: (cat.products||[]).map(p => {
    const seguia = p.area==null || p.area==="" || Math.abs((Number(p.area)||0) - antiga) < 0.001;
    return seguia ? { ...p, area: nova } : p;
  }) })) };
}
// Produtos da mesma cultura (mesmo nome, mesma temporada) na safra arquivada mais recente. Volta a cultura pronta pra entrar
// na safra atual: preços de compra/fornecedor/revenda/vencimento zerados e área 0 (segue a área
// da cultura quando ela for definida). null se nenhuma safra arquivada tem produtos dela.
function culturaDaSafraAnterior(nome, arquivadas, verao) {
  const conta = c => (c && Array.isArray(c.categories) ? c.categories : []).reduce((s,cat)=>s+((cat&&cat.products)||[]).length,0);
  const lista = [...(arquivadas||[])].reverse();
  for (const chave of [verao ? "dataVerao" : "dataInverno"]) {
    for (const arq of lista) {
      const c = arq && arq[chave] && arq[chave][nome];
      if (!c || !conta(c)) continue;
      const copia = JSON.parse(JSON.stringify(c));
      copia.categories = (copia.categories||[]).map(cat => ({ ...cat, products: ((cat&&cat.products)||[]).map(pr => ({
        ...pr, area: 0, preco_compra: null, fornecedor_compra: null, revenda: "", vencimento: "",
      })) }));
      return { cultura: { ...copia, area: 0 }, safra: arq.nome || "" };
    }
  }
  return null;
}
function calcProdTotal(p, cat, culture) {
  const preco = precoEfetivo(p);
  return calcProdQtd(p, cat, culture) * preco;
}
// Quantidade do produto, pela fórmula da categoria — a mesma que a tela mostra na coluna QTD.
function calcProdQtd(p, cat, culture) {
  if (cat && cat.name === "TS") return calcQtdTS(p, culture);
  if (cat && cat.name === "Sementes") return p.qtd||0;
  return p.dose > 0 ? p.dose * p.area : p.area;
}
// Extrai nome + dose (kg/ha) de um texto livre do Planejamento de Campo, tipo "Yara Basa 128 kg",
// "5-37-00 150 kg" (fórmula NPK com números e hífen no nome, tipo adubo formulado) ou só "241 kg"
// (sem nome). A dose é o primeiro número "solto" do texto — um token que é só dígitos (com vírgula
// ou ponto decimal opcional), sem hífen grudado — pra não confundir com um nome de fórmula tipo
// "5-37-00", que também começa com dígito mas não é a dose. O nome é tudo antes desse número.
function parseAdubacaoTexto(texto) {
  const t = String(texto||"").trim();
  if (!t) return { nome:"", dose:0 };
  const tokens = t.split(/\s+/);
  for (let i=0;i<tokens.length;i++) {
    if (/^\d+(?:[.,]\d+)?$/.test(tokens[i])) {
      return { nome: tokens.slice(0,i).join(" ").trim(), dose: parseFloat(tokens[i].replace(",",".")) };
    }
  }
  return { nome:"", dose:0 };
}
function extrairDoseKg(texto) { return parseAdubacaoTexto(texto).dose; }
// Nome do produto (a parte antes da dose) do mesmo texto — usado pra manter o nome do produto
// base de Adubação na Programação igual ao que está escrito no Planejamento, em vez de um nome
// antigo que sobrou lá.
function extrairNomeAdubacao(texto) { return parseAdubacaoTexto(texto).nome; }
// Quantidade de sementes (bags/sacos) a partir da população (sementes/metro) e área do lote.
// Fórmula do usuário: sementes totais = população × 20000 × área; bag de soja = 5.000.000 sementes; saco de milho = 60.000 sementes.
const SEMENTES_POR_UNIDADE = { bag: 5000000, saco: 60000 };
// Embalagens de semente por cultura (sementes por unidade):
//  - Soja: bag 5.000.000 · saco 200.000
//  - Feijão: bag 3.500.000 · saco 140.000
//  - Sorgo: saco 500.000 · Milho: saco 60.000
// Soja e feijão são comprados em bags inteiros + sacos pra completar (ver bagsESacosSemente).
const EMBALAGEM_BAG_SACO = { soja: { bag: 5000000, saco: 200000 }, feijao: { bag: 3500000, saco: 140000 } };
function embalagemBagSaco(cultura) {
  if (cultura === "Soja") return EMBALAGEM_BAG_SACO.soja;
  if (/feij/i.test(cultura||"")) return EMBALAGEM_BAG_SACO.feijao;
  return null;
}
function sementesPorUnidade(cultura, unidade) {
  if (/sorgo/i.test(cultura||"")) return 500000;
  const emb = embalagemBagSaco(cultura);
  if (emb) return emb[unidade] || emb.bag;
  return SEMENTES_POR_UNIDADE[unidade] || SEMENTES_POR_UNIDADE.saco;
}
function unidadePadraoSemente(cultura) {
  return (cultura === "Soja" || /feij/i.test(cultura||"")) ? "bag" : "saco";
}
function calcQtdSementes(row) {
  const cultura = row.cultura || "";
  const conhecida = cultura === "Soja" || cultura.startsWith("Milho") || /sorgo|feij/i.test(cultura);
  if (!conhecida) return null; // fórmula confirmada para Soja (bag), Milho (saco), Sorgo (saco) e Feijão (bag)
  const pop = parseFloat(row.populacao)||0;
  const area = parseFloat(row.area)||0;
  if (!pop || !area) return 0;
  const unidade = row.unidadeQtd || unidadePadraoSemente(cultura);
  const qtd = (pop * 20000 * area) / sementesPorUnidade(cultura, unidade);
  // +3% de margem de segurança em cima da quantidade já em sc/bag, pra não faltar semente.
  return qtd * 1.03;
}
// Soja e feijão: quantas sementes a linha pede (população × 20.000 × área, +3% de margem).
function sementesDaLinha(row) {
  const pop = parseFloat(row && row.populacao)||0, area = parseFloat(row && row.area)||0;
  return pop * 20000 * area * 1.03;
}
// Em vez de "7,1 bags", bags inteiros + sacos pra completar (sacos arredondados pra cima; se os
// sacos chegarem a um bag, vira mais um bag). Só pra soja e feijão.
function dividirEmBagsESacos(sementes, emb) {
  if (!(sementes > 0) || !emb) return null;
  let bags = Math.floor(sementes / emb.bag + 1e-9);
  let sacos = Math.ceil((sementes - bags * emb.bag) / emb.saco - 1e-9);
  if (sacos * emb.saco >= emb.bag) { bags += 1; sacos = 0; }
  const tBags = bags ? `${bags} bag${bags===1?"":"s"}` : "", tSacos = sacos ? `${sacos} saco${sacos===1?"":"s"}` : "";
  return { bags, sacos, texto: [tBags, tSacos].filter(Boolean).join(" + ") };
}
function bagsESacosSemente(row) {
  const emb = embalagemBagSaco(row && row.cultura);
  return emb ? dividirEmBagsESacos(sementesDaLinha(row), emb) : null;
}
function calcCultureTotals(culture) {
  const insumos = (culture.categories||[]).reduce((s,cat)=>s+(cat.products||[]).reduce((ss,p)=>ss+calcProdTotal(p,cat,culture),0),0);
  const opSum   = Object.values(culture.op_costs||{}).reduce((s,v)=>s+v,0);
  return { insumos, opTotal:opSum, total: culture.area>0 ? insumos/culture.area + opSum : 0 };
}
// Produto já resolvido não precisa ser cotado de novo: já tem em estoque (marcado na obs),
// está só em avaliação (marcado "avaliar" na obs — ainda não é pra sair cotando), já tem uma
// compra real registrada (preco_compra, preenchido quando uma cotação é fechada ou uma compra
// manual atualiza o custo), ou já tem preço + revenda + vencimento preenchidos à mão direto na
// Programação (ex: preço fechado com o grupo de compras) — o preço sozinho não conta, porque o
// preço de referência já vem preenchido em praticamente todo produto desde o planejamento; só
// quando os três estão preenchidos juntos é sinal de compra fechada.
function fechadoNaPlanilha(p) {
  return p.preco_unit>0 && (p.revenda||"").trim() && (p.vencimento||"").trim();
}
function produtoJaResolvido(p) {
  const obs = (p.obs||"").trim().toLowerCase();
  // >0, não "!=null": um clique sem querer no campo Compra(R$) grava 0 (parseNumBR de campo
  // vazio vira 0, não null) — R$ 0,00 não é uma compra fechada de verdade, e contar como
  // resolvido tirava o produto inteiro da soma da Cotação sem nenhuma compra ter acontecido.
  return obs.includes("estoque") || obs.includes("avaliar") || p.preco_compra>0 || fechadoNaPlanilha(p);
}
// Só Químicos vão da Programação pra Compras: TS, Kit Sulco, Herbicidas, Foliares, Fungicidas,
// Inseticidas e Óleos/Adjuvantes. Adubação e Sementes são poucos itens e continuam sendo lançados
// à mão em Compras (ou pela importação da planilha do grupo de compras).
function categoriaDeQuimicos(nomeCategoria) {
  return nomeCategoria !== "Adubação" && nomeCategoria !== "Sementes";
}
// Compra feita FORA de cotação, lançada direto na Programação: químico com dose, PREÇO DE COMPRA,
// revenda e vencimento preenchidos à mão (oportunidade de mercado, ou compra fechada antes de
// cotar). Fechar uma cotação já cria o lançamento em Compras sozinho, mas esse caminho não criava
// nada — o produto ficava comprado na Programação e invisível em Compras, porque a mesma regra que
// tira ele da cotação também o deixava fora de todo o resto.
//  - o preço é o de COMPRA, nunca o de referência: o de referência é o do ano anterior, só serve
//    pra comparar se comprou mais barato ou mais caro.
//  - fornecedor_compra com nome de fornecedor significa que o preço veio de uma cotação fechada,
//    que já criou o lançamento em Compras: não duplica. O marcador "Compra manual", posto pelo
//    botão "Atualizar Custo na Programação", NÃO conta — ele só diz que o custo foi recalculado a
//    partir de Compras, e excluir por causa dele impedia o produto de ser lançado de novo depois.
//  - "estoque" na observação é sobra de estoque (produto antigo, provavelmente já pago), não
//    compra nova; "avaliar" ainda nem foi decidido.
//  - compra à vista não tem data de vencimento: "pago" escrito na revenda ou no vencimento vale
//    como pagamento definido. Ela foi paga mas ainda NÃO foi entregue, então precisa aparecer em
//    Compras do mesmo jeito — é justamente o produto que ainda falta chegar.
function compraPagaAVista(p) {
  return /\bpag[oa]s?\b/i.test(((p.revenda||"") + " " + (p.vencimento||"")));
}
// Pagamento definido: ou tem data de vencimento, ou está marcado como pago (à vista).
function pagamentoDefinido(p) {
  return !!(p.vencimento||"").trim() || compraPagaAVista(p);
}
function compraForaDeCotacao(p) {
  const obs = (p.obs||"").trim().toLowerCase();
  if (obs.includes("estoque") || obs.includes("avaliar")) return false;
  const veioDeCotacao = !!(p.fornecedor_compra||"").trim() && p.fornecedor_compra !== "Compra manual";
  return !!(p.produto||"").trim() && p.dose > 0 && p.preco_compra > 0 && !veioDeCotacao
    && !!(p.revenda||"").trim() && pagamentoDefinido(p);
}
// Percorre uma Programação (Verão ou Inverno) e devolve um lançamento de Compras pra cada químico
// comprado fora de cotação. O mesmo produto costuma estar em várias culturas (Offroad na soja, no
// milho e no feijão), mas a compra foi UMA só — então os volumes das culturas são somados num
// único lançamento por produto, em vez de três linhas repetidas do mesmo nome na mesma pasta.
// Unidades diferentes ficam separadas, porque somar litro com quilo não faria sentido.
// A chave origemProg identifica o lançamento, pra poder atualizar em vez de duplicar quando o
// preço/revenda mudar depois. O prefixo "v2" marca o formato somado: lançamento com chave em
// formato antigo (uma linha por cultura) é descartado pelo efeito que mantém Compras em dia.
const PREFIXO_ORIGEM_PROG = "v3";
// A Programação e Compras usam vocabulários diferentes de unidade: "Lt"/"Tn" lá, "L"/"TN" aqui.
// Sem traduzir, o <select> de Compras não achava a opção "Lt" e caía na primeira da lista — por
// isso tudo aparecia como tonelada — e o mesmo produto com "Lt" numa cultura e sem unidade em
// outra virava dois lançamentos em vez de um.
// Tamanho de UMA dose escrito no Obs da Programação ("50 ml", "dose de 100 mL", "60 g").
// { qtd, unidade, texto } já na unidade de compra (ml → L, g → kg) ou null. L/kg só valem com a
// palavra "dose" junto; taxa por hectare ("2 L/ha") e Obs de estoque ("980 l em estoque") não contam.
function tamanhoDaDose(obs) {
  const texto = String(obs||"");
  if (/estoque/i.test(texto)) return null;
  const m = /(\d+(?:[.,]\d+)?)\s*(ml|l|lt|litros?|g|kg)\b(?!\s*\/)/i.exec(texto);
  if (!m) return null;
  // Só com a palavra "dose" no Obs: um "200 g" solto num foliar é a dose por hectare, e converter
  // ali multiplicava o preço (R$ 205 → R$ 1.025).
  if (!/dose/i.test(texto)) return null;
  const n = Number(m[1].replace(",", "."));
  if (!(n > 0)) return null;
  const u = m[2].toLowerCase();
  if (u === "ml") return { qtd: n/1000, unidade: "L", texto: m[0].trim() };
  if (u === "g") return { qtd: n/1000, unidade: "kg", texto: m[0].trim() };
  return { qtd: n, unidade: u === "kg" ? "kg" : "L", texto: m[0].trim() };
}
// Inoculante comprado em DOSES (nota com quantidade e preço por dose) de um produto planejado em
// L/kg com o tamanho da dose no Obs: converte pra unidade da Programação. 23.600 doses × 50 ml =
// 1.180 L; R$ 1,20/dose ÷ 0,05 = R$ 24,00/L. O total pago não muda. Só quando a planilha não
// declarou outra unidade (ou declarou dose).
function converterCompraEmDoses(bruto, cand) {
  const t = cand && cand.tamanhoDose;
  if (!t || !bruto || (bruto.unidadePlanilha && !/^doses?$/i.test(bruto.unidadePlanilha))) return null;
  if (cand.unidade && cand.unidade !== t.unidade) return null;
  return {
    quantidade: Math.round(bruto.quantidade * t.qtd * 1000) / 1000,
    precoUnitario: Math.round(bruto.precoUnitario / t.qtd * 100) / 100,
    unidade: t.unidade,
    conversaoDose: { doses: bruto.quantidade, precoDose: bruto.precoUnitario, tamanho: t.texto },
  };
}
function unidadeCompraDaProgramacao(u) {
  const map = { lt:"L", l:"L", tn:"TN", t:"TN", kg:"kg", bag:"bag", sc:"sc", doses:"doses" };
  return map[String(u||"").trim().toLowerCase()] || "L";
}
// Por que um produto da Programação NÃO virou compra. Espelha, motivo a motivo, o que
// compraForaDeCotacao decide — quando mexer numa, mexa na outra. Devolve null quando o produto
// entrou normalmente.
function motivoForaDaCompra(p, cat) {
  const obs = (p.obs||"").trim().toLowerCase();
  if (!(p.produto||"").trim()) return "linha sem nome de produto";
  if (!categoriaDeQuimicos(cat.name)) return cat.name + " não vai pra Compras automaticamente";
  if (obs.includes("estoque")) return 'observação diz "estoque" — é sobra, não compra nova';
  if (obs.includes("avaliar")) return 'observação diz "avaliar" — ainda não foi decidido';
  const veioDeCotacao = !!(p.fornecedor_compra||"").trim() && p.fornecedor_compra !== "Compra manual";
  if (veioDeCotacao) return "veio de cotação fechada (" + p.fornecedor_compra + ") — já foi lançado por lá";
  if (!(p.dose > 0)) return "sem dose preenchida";
  if (!(p.preco_compra > 0)) return "sem PREÇO DE COMPRA — só o de referência não conta como compra";
  if (!(p.revenda||"").trim()) return "sem revenda";
  if (!pagamentoDefinido(p)) return 'sem vencimento e sem "pago"';
  return null;
}
// Varre a Programação de uma temporada e devolve, produto por produto, de onde saiu cada volume e
// o que ficou de fora — com o motivo. É o que responde "por que o Roundup não somou tudo?" sem
// precisar abrir cultura por cultura conferindo campo a campo.
// Também aponta dois casos que não são erro de preenchimento e sim de escrita, e que por isso
// nunca apareceriam como "faltando": o mesmo produto com UNIDADES diferentes entre culturas (vira
// lançamento separado de propósito, somar litro com quilo não faz sentido) e NOMES parecidos que
// provavelmente são o mesmo produto escrito de dois jeitos ("Roundup Original" x "Roundup").
function conferirVolumesProgramacao(dProg, temporadaLabel) {
  const porNome = new Map();  // nome normalizado -> { display, dentro:[], fora:[], unidades:Set }
  Object.entries(dProg||{}).forEach(([cultura, c]) => {
    (c.categories||[]).forEach(cat => {
      (cat.products||[]).forEach(p => {
        const nome = (p.produto||"").trim();
        if (!nome) return;
        const k = normalizarNome(nome);
        if (!porNome.has(k)) porNome.set(k, { display:nome, dentro:[], fora:[], unidades:new Set() });
        const reg = porNome.get(k);
        const motivo = motivoForaDaCompra(p, cat);
        const qtd = calcProdQtd(p, cat, c);
        const unidade = unidadeCompraDaProgramacao(p.unidade);
        const item = { cultura, categoria:cat.name, qtd, unidade, motivo };
        if (motivo || !(qtd > 0)) {
          reg.fora.push({ ...item, motivo: motivo || "quantidade dá zero (dose ou área em branco)" });
        } else {
          reg.dentro.push(item);
          reg.unidades.add(unidade);
        }
      });
    });
  });
  const nomes = [...porNome.keys()];
  return [...porNome.entries()].map(([k, reg]) => {
    // Só interessa o que de fato entrou em Compras: produto que nem chegou lá não "deixou de somar".
    if (!reg.dentro.length) return null;
    const alertas = [];
    if (reg.unidades.size > 1) {
      alertas.push("unidades diferentes entre as culturas (" + [...reg.unidades].join(", ")
        + ") — viram lançamentos separados, porque somar unidades diferentes não faria sentido");
    }
    const parecidos = nomesParecidos(k, nomes).map(o => porNome.get(o).display);
    if (parecidos.length) {
      alertas.push("tem produto de nome parecido na Programação (" + parecidos.join(", ")
        + ") — se for o mesmo, escreva igual nas duas culturas pra somar junto");
    }
    // "fora" só vale como aviso quando é preenchimento faltando. Categoria não-química, estoque,
    // avaliar e cotação fechada são decisões, não esquecimento.
    const faltando = reg.fora.filter(f => /sem |quantidade dá zero/.test(f.motivo));
    const outros = reg.fora.filter(f => !faltando.includes(f));
    // Entra no painel sempre que ALGUMA cultura ficou de fora, seja qual for o motivo. Filtrar
    // por "campo faltando" escondia justamente o caso de quem vem perguntar por que o volume não
    // fechou: a cultura que saiu por "estoque", "avaliar" ou cotação já fechada some da conta
    // igual, e o produto não aparecia em lugar nenhum pra explicar o número menor.
    const temAlgoAContar = faltando.length || outros.length || alertas.length;
    // Total por unidade, nunca um total só: litro e quilo do mesmo produto viram lançamentos
    // separados e somá-los daria um número sem significado.
    const porUnidade = new Map();
    reg.dentro.forEach(d => porUnidade.set(d.unidade, (porUnidade.get(d.unidade)||0) + d.qtd));
    return { produto: reg.display, temporada: temporadaLabel, temAlgoAContar,
      totalPorUnidade: [...porUnidade.entries()].map(([unidade,qtd])=>({unidade,qtd})),
      dentro: reg.dentro, faltando, outros, alertas };
  }).filter(Boolean).sort((a,b) => a.produto.localeCompare(b.produto));
}
function comprasDaProgramacao(dProg, temporadaLabel, safra) {
  const arred = (n, casas) => { const f = Math.pow(10, casas); return Math.round(n*f)/f; };
  const porProduto = new Map();
  Object.values(dProg||{}).forEach(c => {
    (c.categories||[]).forEach(cat => {
      if (!categoriaDeQuimicos(cat.name)) return;
      (cat.products||[]).forEach(p => {
        if (!compraForaDeCotacao(p)) return;
        const qtd = calcProdQtd(p, cat, c);
        if (!(qtd > 0)) return;
        const unidade = unidadeCompraDaProgramacao(p.unidade);
        const chave = [PREFIXO_ORIGEM_PROG, safra, temporadaLabel, normalizarNome(p.produto), unidade].join("|");
        // Compra à vista não tem data: a coluna Vencimento mostra "Pago (à vista)", pra separar
        // do que ainda tem boleto a vencer sem deixar a linha em branco.
        const venc = (p.vencimento||"").trim() || (compraPagaAVista(p) ? "Pago (à vista)" : "");
        const atual = porProduto.get(chave);
        if (!atual) {
          porProduto.set(chave, { origemProg:chave, safra, categoria:"Químicos "+temporadaLabel,
            produto:p.produto.trim(), unidade, quantidade:qtd, valorTotal:qtd*p.preco_compra,
            revendas:new Set([(p.revenda||"").trim()]), vencimentos:new Set([venc]), tratamento:"" });
        } else {
          atual.quantidade += qtd;
          atual.valorTotal += qtd * p.preco_compra;
          atual.revendas.add((p.revenda||"").trim());
          atual.vencimentos.add(venc);
        }
      });
    });
  });
  return [...porProduto.values()].map(g => {
    // Preço unitário: média ponderada pela quantidade exata — normalmente é o mesmo preço em
    // todas as culturas, e aí a média dá exatamente ele.
    const precoUnitario = g.quantidade > 0 ? arred(g.valorTotal/g.quantidade, 6) : 0;
    // Quantidade sempre pra cima, em unidade inteira: produto não é vendido quebrado. A conta da
    // Programação dá 69,9 L de Dote (0,3 x 233 ha), mas a compra é de 70 L.
    const quantidade = Math.ceil(arred(g.quantidade, 6));
    return { origemProg:g.origemProg, safra:g.safra, categoria:g.categoria, produto:g.produto,
      unidade:g.unidade, quantidade, precoUnitario,
      valorTotal: arred(quantidade * precoUnitario, 2),
      fornecedor: [...g.revendas].filter(Boolean).join(" + "),
      obs: [...g.vencimentos].filter(Boolean).join(" + "), // em Compras essa coluna é rotulada "Vencimento"
      tratamento: "" };
  });
}
// Mesmo produto escrito com e sem a marca da empresa na frente: "NutriNicomomag" e "Nicomomag"
// (o "Nutri" é só o nome da empresa), "Fox Xpro" e "Xpro". Recebe duas chaves já normalizadas.
// A regra é conservadora de propósito, porque juntar errado é pior que deixar separado:
//  - só junta quando um nome TERMINA com o outro (a marca vem na frente), nunca quando apenas
//    começa — senão "Prêmio Plus" viraria "Prêmio", que é outro produto;
//  - o que sobra na frente tem que ser UMA palavra só, o nome da empresa;
//  - o nome menor precisa ter pelo menos 5 letras, pra não juntar sigla curta;
//  - nenhum dos dois pode ter número: é justamente aí que mora a diferença real em fórmula
//    ("20-05-20" x "20-05-30") e em código de variedade ("AS 1868" x "AS 1868 PRO2");
//  - nome com barra ("A / B") só junta se for igualzinho, porque a barra já é uma composição.
function mesmoProdutoQuaseIgual(a, b) {
  if (a === b) return true;
  if (!a || !b) return false;
  if (/\d/.test(a) || /\d/.test(b)) return false;
  if (a.includes("/") || b.includes("/")) return false;
  const [curto, longo] = a.length <= b.length ? [a, b] : [b, a];
  if (curto.length < 5 || !longo.endsWith(curto)) return false;
  const marca = longo.slice(0, longo.length - curto.length).trim();
  return !!marca && !marca.includes(" ");
}
// Junta no mapa de cotação as entradas que são o mesmo produto escrito de um jeito e de outro,
// somando as quantidades. O rótulo que sobra é a grafia mais completa — é o nome que o fornecedor
// reconhece.
function juntarQuaseIguais(map) {
  const chaves = Object.keys(map);
  for (let i = 0; i < chaves.length; i++) {
    for (let j = i + 1; j < chaves.length; j++) {
      const a = chaves[i], b = chaves[j];
      if (!map[a] || !map[b] || !mesmoProdutoQuaseIgual(a, b)) continue;
      const [alvo, extra] = map[a].nome.length >= map[b].nome.length ? [a, b] : [b, a];
      map[alvo].qtd_total += map[extra].qtd_total;
      delete map[extra];
    }
  }
  return map;
}
// Um nome ser o começo do outro, palavra por palavra, é o caso mais comum de nome quase igual
// escrito diferente: "Heavy" x "Heavy Oil", "Roundup" x "Roundup Original", "Tricho" x
// "Tricho N". A similaridade por letra não pega esses (bigramas dão 0,67 pra Heavy x Heavy Oil,
// abaixo do limiar), e é justamente onde o volume se parte em dois em vez de somar.
function nomeComecaComOOutro(a, b) {
  const pa = a.split(" ").filter(Boolean), pb = b.split(" ").filter(Boolean);
  const n = Math.min(pa.length, pb.length);
  if (!n || pa.length === pb.length) return false;
  for (let i=0;i<n;i++) if (pa[i] !== pb[i]) return false;
  return true;
}
// Entre os nomes normalizados de uma lista, quais parecem ser o MESMO produto escrito diferente:
// um terminando no outro (marca na frente), um começando no outro, ou similaridade alta por
// letra. Usado tanto no Conferir Volumes de Compras quanto nas telas de Cotação, pra avisar ANTES
// de mandar pro fornecedor — juntar sozinho seria arriscado demais, o app só aponta.
function nomesParecidos(chaveAlvo, todasAsChaves) {
  return todasAsChaves.filter(o => o !== chaveAlvo && (mesmoProdutoQuaseIgual(chaveAlvo, o)
    || nomeComecaComOOutro(chaveAlvo, o) || similaridadeNomes(chaveAlvo, o) >= LIMIAR_MESMA_IA));
}
// Casa uma linha da planilha do grupo de compras com um produto da Programação. Três níveis,
// porque a certeza de cada um é diferente e só o primeiro pode passar sozinho:
//  - "igual": mesma chave (acento, maiúscula e ordem da barra já normalizados) ou nome quase
//    igual ("Heavy" x "Heavy Oil") — casa sem perguntar;
//  - "sugestao": o nome só se parece, ou o que bate é o INGREDIENTE ATIVO e não o nome (comprei
//    "Tecnup" onde planejei "Roundup") — precisa de confirmação, porque o mesmo ingrediente ativo
//    numa concentração diferente não vale a mesma dose;
//  - null: não achou, entra só como compra e não mexe no custo.
function casarCompraNaProgramacao(nomeComprado, iaComprado, candidatos) {
  const chave = chaveProduto(nomeComprado);
  if (!chave) return null;
  const exato = candidatos.find(c => c.chave === chave)
             || candidatos.find(c => mesmoProdutoQuaseIgual(c.chave, chave));
  if (exato) return { chave: exato.chave, nivel: "igual", motivo: "nome igual" };
  const parecido = candidatos.find(c => nomeComecaComOOutro(c.chave, chave)
                                     || similaridadeNomes(c.chave, chave) >= LIMIAR_MESMA_IA);
  if (parecido) return { chave: parecido.chave, nivel: "sugestao", motivo: "nome parecido" };
  // Ingrediente da compra: a coluna da planilha; sem ela, o parêntese do nome ("Tagger (lufenuron 50)").
  const parentese = /\(([^)]+)\)\s*$/.exec(String(nomeComprado||""));
  const iaTexto = (iaComprado||"").trim() || (parentese ? parentese[1] : "");
  const ia = conjuntoIngredientes(iaTexto);
  // Produto com o I.A. em branco mas com o NOME sendo o ingrediente ("Acetamiprid") também é
  // lugar guardado.
  const guardado = ia && candidatos.find(c => !c.ia && conjuntoIngredientes(c.nome) === ia);
  if (guardado) return { chave: guardado.chave, nivel: "igual", motivo: "planejado pelo ingrediente ativo", porIA: true, iaTexto };
  const porIA = ia && candidatos.find(c => c.ia && c.ia === ia);
  // Bateu o ingrediente ativo e o produto planejado era só o ingrediente ("Diquat" com I.A.
  // "Diquat")? Então não há o que confirmar: aquele nome era um lugar guardado esperando o genérico
  // que fosse comprado, e qualquer produto desse ingrediente é o que estava planejado ali. Casa
  // sozinho, pra a Programação já ficar com o nome que vai na nota fiscal e na recomendação.
  // Já quando o planejado tem marca de verdade ("Roundup Original" x "Tecnup"), a confirmação
  // continua: aí são dois produtos distintos do mesmo ingrediente, e trocar um pelo outro muda a
  // dose se a concentração for diferente.
  if (porIA) return { chave: porIA.chave, porIA: porIA.placeholderIA, iaTexto,
    nivel: porIA.placeholderIA ? "igual" : "sugestao",
    motivo: porIA.placeholderIA ? "planejado pelo ingrediente ativo" : "mesmo ingrediente ativo" };
  return null;
}
// O conjunto de ingredientes ativos de um produto, num texto comparável. Produto com dois, três
// ou quatro ingredientes só é o MESMO produto se tiver EXATAMENTE os mesmos: um "Glifosato" não é
// um "Glifosato + 2,4-D", e uma mistura a que falta um ingrediente é outro produto, com outra
// recomendação. Então a comparação é de conjunto inteiro, nunca de pedaço.
// Separa por "+" e "/", normaliza cada ingrediente e ORDENA, pra que a ordem em que foram
// escritos não conte ("Piraclostrobina + Fluxapiroxade" = "Fluxapiroxade + Piraclostrobina").
// NÃO separa por vírgula de propósito: ingrediente de verdade leva vírgula no nome ("2,4-D"), e
// quebrar nela transformaria um ingrediente em dois e faria produtos diferentes parecerem iguais.
// Concentração não conta ("Lufenuron 100" = "lufenuron 50 g/L" = "Lufenuron"): é o mesmo
// ingrediente — a diferença de concentração vira ajuste de dose (fatorDoseConcentracao).
function conjuntoIngredientes(txt) {
  const semUnidade = String(txt||"").replace(/\d+(?:[.,]\d+)?\s*(?:g|mg|ml|kg|l|%)\s*\/\s*(?:l|kg|ha)\b/gi, " ");
  const semNumeroSolto = t => t.split(" ").filter(w => !/^\d+(?:[.,]\d+)?(?:%|g|ml|l|kg)?$/.test(w)).join(" ").trim();
  return semUnidade.split(/[+\/]/).map(s => semNumeroSolto(normalizarNome(s))).filter(Boolean).sort().join("|");
}
// Concentração escrita junto de UM ingrediente só ("Lufenuron 100", "lufenuron 50 g/L",
// "Acetamiprid 20%"). { valor, unidade } (unidade "" = número solto) ou null quando não dá pra
// saber: mistura de ingredientes, nenhum número ou mais de um.
function concentracaoIA(texto) {
  const t = String(texto||"").trim();
  if (!t || /[+\/]/.test(t.replace(/\d+(?:[.,]\d+)?\s*(?:g|mg|ml|kg|l)\s*\/\s*(?:l|kg)\b/gi, ""))) return null;
  const nums = [...t.matchAll(/(\d+(?:[.,]\d+)?)\s*(%|(?:g|mg|ml)\s*\/\s*(?:l|kg)\b)?/gi)];
  if (nums.length !== 1) return null;
  const valor = Number(nums[0][1].replace(",", "."));
  if (!(valor > 0)) return null;
  return { valor, unidade: (nums[0][2]||"").replace(/\s+/g, "").toLowerCase() };
}
// Planejado "Lufenuron 100" e comprado "lufenuron 50" → a dose da Programação dobra (fator 2).
// Número solto vale junto de g/L; % só conversa com %. Sem as duas concentrações → null.
function fatorDoseConcentracao(planejado, comprado) {
  const a = concentracaoIA(planejado), b = concentracaoIA(comprado);
  if (!a || !b || a.valor === b.valor) return null;
  const compativel = a.unidade === b.unidade || (!a.unidade && b.unidade !== "%") || (!b.unidade && a.unidade !== "%");
  return compativel ? { fator: a.valor / b.valor, de: a.valor, para: b.valor } : null;
}
// Nome comercial pra gravar na Programação quando o produto planejado era só o ingrediente ativo.
// Tira do nome comprado o parêntese que apenas repete o ingrediente ("Blow Out (diquat)" vira
// "Blow Out"), porque o ingrediente continua guardado no campo próprio dele e repetir no nome só
// deixa a tabela mais larga. Parêntese com qualquer outra coisa dentro fica como está.
function nomeComercialDaCompra(nomeComprado, ingredienteAtivo) {
  const nome = String(nomeComprado||"").trim();
  const m = /^(.*?)\s*\(([^)]+)\)\s*$/.exec(nome);
  if (!m) return nome;
  const fora = m[1].trim();
  if (!fora) return nome;
  return conjuntoIngredientes(m[2]) === conjuntoIngredientes(ingredienteAtivo) ? fora : nome;
}
// Traduz a unidade da Programação (kg/Lt/Tn/bag/sc/doses) pro vocabulário de cada tela de
// Cotação — cada uma só aceita um conjunto próprio de unidades (ver unitOptions):
// Insumos = L/KG/doses, Adubação = TN/KG. Sem isso a unidade tinha que ser adivinhada — e a
// adivinhação usava o campo ERRADO (p.fase, que é a fase de aplicação tipo "Pré"/"V4", não
// unidade nenhuma), por isso quase tudo caía no padrão "L" mesmo sendo kg ou dose.
function unidadeCotacaoInsumos(u) {
  const map = { lt:"L", l:"L", kg:"KG", doses:"doses", tn:"KG", t:"KG", bag:"KG", sc:"KG" };
  return map[String(u||"").trim().toLowerCase()] || "L";
}
function unidadeCotacaoAdubacao(u) {
  const map = { tn:"TN", t:"TN", kg:"KG", lt:"KG", l:"KG", doses:"KG", bag:"KG", sc:"KG" };
  return map[String(u||"").trim().toLowerCase()] || "TN";
}
function derivarProdutos(data, excluirAdubacao=false) {
  const map = {};
  Object.values(data||{}).forEach(culture => {
    (culture.categories||[]).forEach(cat => {
      // Adubação e Sementes têm cotações próprias e dedicadas — não entram na de Insumos.
      if (excluirAdubacao && (cat.name === "Adubação" || cat.name === "Sementes")) return;
      (cat.products||[]).forEach(p => {
        if (!p || !p.produto || produtoJaResolvido(p)) return;
        const key = chaveProduto(p.produto);
        // TS tem a dose lançada por 100kg de semente, não por hectare: a quantidade é
        // dose × (kg semente/ha ÷ 100) × área — a mesma conta que a Programação já mostra na
        // coluna Qtd. Com dose × área a cotação de TS saía inflada (com 70 kg semente/ha, pedia
        // ~43% a mais do que o necessário).
        const qtd = cat.name === "TS" ? calcQtdTS(p, culture) : (p.dose > 0 ? p.dose * p.area : p.area);
        // Somando duplicata: mantém como rótulo a grafia mais completa (a mais longa, ou seja,
        // a com acento/espaço na barra) — é esse nome que vai pro fornecedor na cotação.
        if (map[key]) { map[key].qtd_total += qtd; if (p.produto.trim().length > map[key].nome.length) map[key].nome = p.produto.trim(); }
        else { map[key] = { nome:p.produto.trim(), unidade:unidadeCotacaoInsumos(p.unidade), qtd_total:qtd, categoria:cat.name, preco_ref:p.preco_unit, ingrediente_ativo:p.ingrediente_ativo||"" }; }
      });
    });
  });
  return Object.values(juntarQuaseIguais(map));
}
function derivarAdubacao(data) {
  const map = {};
  Object.values(data||{}).forEach(culture => {
    (culture.categories||[]).forEach(cat => {
      if (cat.name !== "Adubação") return;
      (cat.products||[]).forEach(p => {
        if (!p || !p.produto || produtoJaResolvido(p)) return;
        const key = chaveProduto(p.produto);
        const qtd = p.dose > 0 ? p.dose * p.area : p.area;
        // Somando duplicata: mantém como rótulo a grafia mais completa (a mais longa, ou seja,
        // a com acento/espaço na barra) — é esse nome que vai pro fornecedor na cotação.
        if (map[key]) { map[key].qtd_total += qtd; if (p.produto.trim().length > map[key].nome.length) map[key].nome = p.produto.trim(); }
        else { map[key] = { nome:p.produto.trim(), unidade:unidadeCotacaoAdubacao(p.unidade), qtd_total:qtd, categoria:"Adubação", preco_ref:p.preco_unit, ingrediente_ativo:p.ingrediente_ativo||"" }; }
      });
    });
  });
  return Object.values(juntarQuaseIguais(map));
}
function derivarSementes(data) {
  const map = {};
  Object.values(data||{}).forEach(culture => {
    (culture.categories||[]).forEach(cat => {
      if (cat.name !== "Sementes") return;
      (cat.products||[]).forEach(p => {
        if (!p || !p.produto || produtoJaResolvido(p)) return;
        const key = chaveProduto(p.produto);
        const qtd = p.qtd||0;
        // Somando duplicata: mantém como rótulo a grafia mais completa (a mais longa, ou seja,
        // a com acento/espaço na barra) — é esse nome que vai pro fornecedor na cotação.
        if (map[key]) { map[key].qtd_total += qtd; if (p.produto.trim().length > map[key].nome.length) map[key].nome = p.produto.trim(); }
        else { map[key] = { nome:p.produto.trim(), unidade:"bag", qtd_total:qtd, categoria:"Sementes", preco_ref:p.preco_unit, ingrediente_ativo:"" }; }
      });
    });
  });
  return Object.values(juntarQuaseIguais(map));
}
// Adiciona um produto digitado à mão numa lista de Cotação (Adubação/Sementes/Insumos). Se já
// existir um com o MESMO nome — por chaveProduto, então "Sulfato de Magnésio" e "Sulfato de
// Magnesio" contam como um só —, SOMA a quantidade nele em vez de criar uma linha duplicada.
// Sem isso, digitar de novo um produto que já estava na lista virava duas colunas do mesmo
// produto. Nomes que só PARECEM iguais ("Tricho" e "Tricho N") não entram aqui — chaveProduto os
// trata como produtos diferentes de propósito, e é o alerta de "produtos parecidos" na tela quem
// avisa desses, deixando a decisão de juntar com quem está vendo a lista.
function adicionarOuSomarProduto(list, novo) {
  const chaveNovo = chaveProduto(novo.nome);
  const idx = list.findIndex(p => chaveProduto(p.nome) === chaveNovo);
  if (idx < 0) return [...list, novo];
  const atual = list[idx];
  const atualizado = { ...atual,
    nome: novo.nome.length > atual.nome.length ? novo.nome : atual.nome,
    qtd_total: (atual.qtd_total||0) + (novo.qtd_total||0),
    preco_ref: novo.preco_ref || atual.preco_ref,
    ingrediente_ativo: atual.ingrediente_ativo || novo.ingrediente_ativo,
  };
  return list.map((p,i) => i===idx ? atualizado : p);
}
// Junta manualmente dois produtos que o usuário confirmou serem o mesmo (ex.: "Tricho" e
// "Tricho N") — soma a quantidade e mantém o nome mais completo. Diferente de
// adicionarOuSomarProduto, aqui os dois nomes já existem como linhas separadas na lista.
function juntarProdutosCotacao(list, nomeA, nomeB) {
  const a = list.find(p=>p.nome===nomeA), b = list.find(p=>p.nome===nomeB);
  if (!a || !b) return list;
  const vencedor = a.nome.length >= b.nome.length ? a : b;
  const juntado = { ...vencedor, qtd_total:(a.qtd_total||0)+(b.qtd_total||0),
    preco_ref: vencedor.preco_ref || (vencedor===a?b.preco_ref:a.preco_ref),
    ingrediente_ativo: vencedor.ingrediente_ativo || (vencedor===a?b.ingrediente_ativo:a.ingrediente_ativo) };
  return list.filter(p=>p.nome!==nomeA && p.nome!==nomeB).concat(juntado);
}

// Liquidação (payoff) de cada tipo de operação financeira de hedge, na data de referência,
// comparando com o(s) strike(s) contratado(s). Não inclui o prêmio — isso é somado à parte,
// já que o prêmio é o prejuízo/ganho máximo mesmo quando a operação vira pó (fora do dinheiro).
function calcPayoffOperacao(tipo, k1, k2, k3, mercado) {
  switch (tipo) {
    case "NDF": return k1 - mercado;
    case "Put": return Math.max(k1 - mercado, 0);
    case "Call": return Math.max(mercado - k1, 0);
    case "Put Spread": return Math.min(Math.max(k1 - mercado, 0), Math.max(k1 - k2, 0));
    case "Call Spread": return Math.min(Math.max(mercado - k1, 0), Math.max(k2 - k1, 0));
    case "Collar":
      if (mercado < k1) return k1 - mercado;
      if (mercado > k2) return -(mercado - k2);
      return 0;
    case "Seagull":
      if (mercado <= k1) return Math.max(k2 - k1, 0);
      if (mercado <= k2) return k2 - mercado;
      if (mercado <= k3) return 0;
      return -(mercado - k3);
    default: return 0;
  }
}
// Resultado final = payoff da liquidação × quantidade, + prêmio (o prêmio é digitado com sinal:
// negativo quando pago, positivo quando recebido) — assim uma Put/Call que vira pó dá resultado
// = -prêmio (a perda máxima), não zero.
function calcResultadoOperacao(o) {
  const payoff = calcPayoffOperacao(o.tipo, o.preco||0, o.strike2||0, o.strike3||0, o.precoSaida||0);
  return payoff * (o.quantidade||0) + (o.premio||0);
}

// Converte "dd/mm/aaaa" em Date; retorna null se o texto não estiver nesse formato.
function parseDataBR(s) {
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec((s||"").trim());
  return m ? new Date(+m[3], +m[2]-1, +m[1]) : null;
}
// Previsão de colheita = data de plantio + ciclo, em dias. É a conta que já era feita à mão na
// planilha do Plano de Campo (16/10/2025 + 117 dias = 10/02/2026). setDate() vira o mês e o ano
// sozinho, então não precisa cuidar de fim de mês nem de ano bissexto na mão.
// Devolve "" quando falta a data ou o ciclo — aí o campo fica em branco pra preencher à mão, em
// vez de inventar uma data a partir de dado que não existe.
function calcPrevisaoColheita(dataPlantio, ciclo) {
  const d = parseDataBR(dataPlantio);
  const dias = Number(ciclo);
  if (!d || !(dias > 0)) return "";
  d.setDate(d.getDate() + dias);
  return `${String(d.getDate()).padStart(2,"0")}/${String(d.getMonth()+1).padStart(2,"0")}/${d.getFullYear()}`;
}

// Fases da lua (Meeus, cap. 49). Devolve [{data: Date local à meia-noite, fase, iso}] das fases que
// começam entre `de` e `ate` (Date), no horário de Brasília (UTC−3, sem horário de verão).
const FASES_LUA = ["Nova","Crescente","Cheia","Minguante"];
function fasesDaLua(de, ate) {
  const rad = Math.PI/180, sen = x => Math.sin(x*rad), cos = x => Math.cos(x*rad);
  const anoFrac = d => d.getFullYear() + (d.getMonth()+0.5)/12;
  const kIni = Math.floor((anoFrac(de) - 2000) * 12.3685) - 2;
  const kFim = Math.ceil((anoFrac(ate) - 2000) * 12.3685) + 2;
  const out = [];
  for (let k0 = kIni; k0 <= kFim; k0++) for (let q = 0; q < 4; q++) {
    const k = k0 + q/4, T = k/1236.85;
    let jde = 2451550.09766 + 29.530588861*k + 0.00015437*T*T - 0.00000015*T*T*T + 0.00000000073*T*T*T*T;
    const E = 1 - 0.002516*T - 0.0000074*T*T;
    const M = 2.5534 + 29.1053567*k - 0.0000014*T*T - 0.00000011*T*T*T;
    const Mp = 201.5643 + 385.81693528*k + 0.0107582*T*T + 0.00001238*T*T*T - 0.000000058*T*T*T*T;
    const F = 160.7108 + 390.67050284*k - 0.0016118*T*T - 0.00000227*T*T*T + 0.000000011*T*T*T*T;
    const Om = 124.7746 - 1.56375588*k + 0.0020672*T*T + 0.00000215*T*T*T;
    if (q === 0 || q === 2) {
      const c = q === 0 ? [-0.40720,0.17241,0.01608,0.01039,0.00739,-0.00514,0.00208] : [-0.40614,0.17302,0.01614,0.01043,0.00734,-0.00515,0.00209];
      jde += c[0]*sen(Mp) + c[1]*E*sen(M) + c[2]*sen(2*Mp) + c[3]*sen(2*F) + c[4]*E*sen(Mp-M) + c[5]*E*sen(Mp+M) + c[6]*E*E*sen(2*M)
        - 0.00111*sen(Mp-2*F) - 0.00057*sen(Mp+2*F) + 0.00056*E*sen(2*Mp+M) - 0.00042*sen(3*Mp) + 0.00042*E*sen(M+2*F)
        + 0.00038*E*sen(M-2*F) - 0.00024*E*sen(2*Mp-M) - 0.00017*sen(Om);
    } else {
      jde += -0.62801*sen(Mp) + 0.17172*E*sen(M) - 0.01183*E*sen(Mp+M) + 0.00862*sen(2*Mp) + 0.00804*sen(2*F)
        + 0.00454*E*sen(Mp-M) + 0.00204*E*E*sen(2*M) - 0.0018*sen(Mp-2*F) - 0.0007*sen(Mp+2*F) - 0.0004*sen(3*Mp)
        - 0.00034*E*sen(2*Mp-M) + 0.00032*E*sen(M+2*F) + 0.00032*E*sen(M-2*F) - 0.00028*E*E*sen(Mp+2*M);
      const W = 0.00306 - 0.00038*E*cos(M) + 0.00026*cos(Mp) - 0.00002*cos(Mp-M) + 0.00002*cos(Mp+M) + 0.00002*cos(2*F);
      jde += q === 1 ? W : -W;
    }
    const brt = new Date((jde - 2440587.5)*86400000 - 3*3600000);   // UTC−3
    const data = new Date(brt.getUTCFullYear(), brt.getUTCMonth(), brt.getUTCDate());
    if (data >= de && data <= ate) out.push({ data, fase: FASES_LUA[q], hora: brt.toISOString().slice(11,16) });
  }
  return out.sort((a,b) => a.data - b.data);
}

const isoDia = d => `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,"0")}-${String(d.getDate()).padStart(2,"0")}`;
const brDia = d => `${String(d.getDate()).padStart(2,"0")}/${String(d.getMonth()+1).padStart(2,"0")}/${d.getFullYear()}`;

// Chuva de uma safra cruzada com as fases da lua, sempre pela MÉDIA dos lotes (o dia em que um
// lote não tem lançamento conta 0 mm nele). Cada fase vale do dia em que começa até a véspera da
// próxima — "semana de lua". `previsto` é {aaaa-mm-dd: mm} da previsão do tempo, ou null.
function analiseChuvaPorLua(recs, previsto) {
  const validos = recs.map(r => ({ d: parseDataBR(r.data), lote: r.lote, mm: Number(r.mm)||0 })).filter(r => r.d);
  if (!validos.length) return null;
  const lotes = Array.from(new Set(validos.map(r => r.lote)));
  const n = lotes.length;
  const somaDia = {};
  validos.forEach(r => { const k = isoDia(r.d); somaDia[k] = (somaDia[k]||0) + r.mm; });
  const primeira = new Date(Math.min(...validos.map(r => r.d)));
  const ultima = new Date(Math.max(...validos.map(r => r.d)));
  const hoje = new Date(); hoje.setHours(0,0,0,0);
  const inicio = new Date(primeira.getFullYear(), primeira.getMonth(), 1);
  // Até hoje, se o último lançamento é recente (dias sem chuva no fim também contam); senão, até o último.
  const fim = (hoje >= ultima && (hoje - ultima) <= 45*86400000) ? hoje : ultima;
  const fases = fasesDaLua(new Date(inicio.getTime() - 9*86400000), new Date(fim.getTime() + 9*86400000));
  const temPrev = !!previsto && Object.keys(previsto).length > 0;
  const dias = [];
  for (let d = new Date(inicio); d <= fim; d.setDate(d.getDate()+1)) {
    const k = isoDia(d);
    const fase = [...fases].reverse().find(f => f.data <= d);
    dias.push({ data: new Date(d), iso: k, media: (somaDia[k]||0)/n, fase: fase ? fase.fase : "", previsto: temPrev && previsto[k] != null ? Number(previsto[k]) : null });
  }
  const semanas = [];
  fases.forEach((f, i) => {
    const prox = fases[i+1];
    const ini = f.data < inicio ? inicio : f.data;
    const fimF = prox ? new Date(prox.data.getTime() - 86400000) : fim;
    const fimS = fimF > fim ? fim : fimF;
    if (fimS < inicio || ini > fim || !prox) return;
    const ds = dias.filter(x => x.data >= ini && x.data <= fimS);
    const prevs = ds.filter(x => x.previsto != null);
    const comChuva = ds.filter(x => x.media > 0);
    semanas.push({ fase: f.fase, comeca: f.data, ini, fim: fimS, dias: ds.length, diasChuva: comChuva.length,
      datasChuva: comChuva.map(x => `${brDia(x.data).slice(0,5)} (${fmtN(x.media, x.media % 1 ? 1 : 0)} mm)`).join(", "),
      media: ds.reduce((a,x) => a + x.media, 0), previsto: prevs.length ? prevs.reduce((a,x) => a + x.previsto, 0) : null });
  });
  const total = dias.reduce((a,x) => a + x.media, 0);
  const porFase = FASES_LUA.map(fase => {
    const ss = semanas.filter(s => s.fase === fase);
    const media = ss.reduce((a,s) => a + s.media, 0);
    const pv = ss.filter(s => s.previsto != null);
    return { fase, semanas: ss.length, media, pct: total ? media/total : 0, previsto: pv.length ? pv.reduce((a,s) => a + s.previsto, 0) : null };
  });
  return { lotes, inicio, fim, dias, semanas, porFase, total, fases: fases.filter(f => f.data >= inicio && f.data <= fim), temPrev,
    totalPrevisto: temPrev ? dias.reduce((a,x) => a + (x.previsto||0), 0) : null };
}

const COR_FASE_LUA = { Nova:"455A64", Crescente:"1565C0", Cheia:"E0A100", Minguante:"6A1B9A" };
const ICONE_FASE_LUA = { Nova:"🌑", Crescente:"🌓", Cheia:"🌕", Minguante:"🌗" };

// Planilha da análise por lua: semana a semana, total por fase, dia a dia e o calendário da lua.
function exportarChuvaPorLuaXlsx(a, safra, local) {
  safra = /^safra\b/i.test(String(safra).trim()) ? String(safra).trim().replace(/^safra\s*/i, "") : safra;
  const cel = (r,c) => XLSX.utils.encode_cell({r,c});
  const r1 = x => x == null ? "" : Math.round(x*10)/10;
  const faixa = `${brDia(a.inicio)} a ${brDia(a.fim)} · média de ${a.lotes.length} lote${a.lotes.length===1?"":"s"} (${a.lotes.join(", ")})`;
  const fonte = a.temPrev ? `Previsão: Open-Meteo, previsão do próprio dia${local ? ` (${local.lat.toFixed(3)}, ${local.lon.toFixed(3)})` : ""}.` : "";
  const montar = (titulo, cab, linhas, numCols, linhaTotal, larguras) => {
    const aoa = [[titulo],[faixa + (fonte ? " · " + fonte : "")],[], cab, ...linhas];
    if (linhaTotal) aoa.push(linhaTotal);
    const ws = XLSX.utils.aoa_to_sheet(aoa);
    ws["!merges"] = [0,1].map(r => ({ s:{r,c:0}, e:{r,c:cab.length-1} }));
    // Colunas largas o bastante pra tabela ocupar a mesma largura do título (no mínimo ~100
    // caracteres), sem cortar o período nem o subtítulo.
    const base = cab.map((h,i) => (larguras && larguras[i]) || Math.max(13, String(h).length+3));
    const soma = base.reduce((x,y)=>x+y,0), alvo = Math.max(soma, 100);
    ws["!cols"] = base.map(w => ({ wch: Math.round(w * alvo / soma) }));
    ws[cel(0,0)].s = { fill:{patternType:"solid",fgColor:{rgb:XLS_VERDE_ESC}}, font:{bold:true,sz:14,color:{rgb:"FFFFFF"}}, alignment:{horizontal:"center"} };
    ws[cel(1,0)].s = { fill:{patternType:"solid",fgColor:{rgb:XLS_VERDE}}, font:{sz:9,color:{rgb:"D7EBD9"}}, alignment:{horizontal:"center",wrapText:true} };
    ws["!rows"] = [{hpt:26},{hpt:30}];
    cab.forEach((_,c) => { ws[cel(3,c)].s = { fill:{patternType:"solid",fgColor:{rgb:XLS_VERDE}}, font:{bold:true,sz:10,color:{rgb:"FFFFFF"}}, border:xlsBordas(), alignment:{horizontal:"center",vertical:"center",wrapText:true} }; });
    const nLin = linhas.length + (linhaTotal ? 1 : 0);
    for (let i = 0; i < nLin; i++) cab.forEach((_,c) => {
      const k = cel(4+i,c); if (!ws[k]) ws[k] = {t:"s", v:""};
      const ehTotal = linhaTotal && i === linhas.length;
      const fase = !ehTotal && c === 0 ? linhas[i][0] : null;
      ws[k].s = { fill:{patternType:"solid",fgColor:{rgb: ehTotal ? "E8F0E9" : (i%2 ? "F7F9F7" : "FFFFFF")}}, border:xlsBordas(),
        font:{ sz:10, bold: ehTotal || !!COR_FASE_LUA[fase], color:{rgb: COR_FASE_LUA[fase] || "222222"} },
        alignment: cab[c] === "Datas das chuvas" ? { horizontal:"left", vertical:"center", wrapText:true }
          : { horizontal: c < (cab.length - numCols) ? "left" : "right", vertical:"center" } };
      if (c >= cab.length - numCols && typeof ws[k].v === "number") ws[k].z = /^(Dias|Nº)/.test(cab[c]) ? "0" : "0.0";
    });
    return ws;
  };
  const wb = XLSX.utils.book_new();
  const cP = a.temPrev ? ["Previsto (mm)","Diferença (mm)"] : [];
  const dif = (real, prev) => prev == null ? "" : r1(real - prev);
  XLSX.utils.book_append_sheet(wb, montar(`Chuva por lua, semana a semana — Safra ${safra}`,
    ["Fase da lua","Começa em","Período","Dias com chuva","Datas das chuvas","Choveu (mm)", ...cP],
    a.semanas.map(s => [s.fase, brDia(s.comeca), `${brDia(s.ini)} a ${brDia(s.fim)}`, s.diasChuva, s.datasChuva || "—", r1(s.media), ...(a.temPrev ? [r1(s.previsto), dif(s.media, s.previsto)] : [])]),
    3 + cP.length, ["TOTAL","","", a.semanas.reduce((x,s)=>x+s.diasChuva,0), "", r1(a.total), ...(a.temPrev ? [r1(a.totalPrevisto), dif(a.total, a.totalPrevisto)] : [])],
    [14, 13, 26, 10, 46, 13, 14, 14]), "Por lua (semana a semana)");
  XLSX.utils.book_append_sheet(wb, montar(`Quanto choveu em cada fase da lua — Safra ${safra}`,
    ["Fase da lua","Nº de semanas","Choveu (mm)","% da chuva", ...(a.temPrev ? ["Previsto (mm)"] : [])],
    a.porFase.map(f => [f.fase, f.semanas, r1(f.media), Math.round(f.pct*100) + "%", ...(a.temPrev ? [r1(f.previsto)] : [])]),
    2 + (a.temPrev ? 1 : 0), null), "Total por fase");
  const diasCom = a.dias.filter(d => d.media > 0 || (d.previsto||0) > 0);
  XLSX.utils.book_append_sheet(wb, montar(`Chuva dia a dia, com a fase da lua — Safra ${safra}`,
    ["Data","Fase da lua","Choveu (mm)", ...cP],
    diasCom.map(d => [brDia(d.data), d.fase, r1(d.media), ...(a.temPrev ? [r1(d.previsto), dif(d.media, d.previsto)] : [])]),
    1 + cP.length, null), "Dia a dia");
  XLSX.utils.book_append_sheet(wb, montar("Calendário da lua (horário de Brasília)", ["Fase","Começa em","Hora"],
    a.fases.map(f => [f.fase, brDia(f.data), f.hora]), 0, null), "Calendário da lua");
  XLSX.writeFile(wb, `Chuva_por_Lua_Safra_${safra}`.replace(/[\/\\ ]/g,"-") + ".xlsx");
}

// Previsão do tempo guardada pelo Open-Meteo (previsão do próprio dia, modelo "best match"),
// somada por dia no fuso de Brasília. Devolve {aaaa-mm-dd: mm}.
async function buscarPrevisaoChuva(lat, lon, de, ate) {
  const url = `https://historical-forecast-api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}`
    + `&start_date=${isoDia(de)}&end_date=${isoDia(ate)}&daily=precipitation_sum&timezone=America%2FSao_Paulo`;
  const resp = await fetch(url);
  const j = await resp.json().catch(() => ({}));
  if (!resp.ok || !j.daily) throw new Error(j.reason || `o serviço de previsão respondeu ${resp.status}`);
  const out = {};
  (j.daily.time||[]).forEach((t,i) => { const v = j.daily.precipitation_sum[i]; if (v != null) out[t] = v; });
  return out;
}

// Lê "-17.79, -50.92" (copiado do Google Maps) ou "-17,79 -50,92".
function lerCoordenadas(txt) {
  const nums = String(txt||"").match(/-?\d+(?:[.,]\d+)?/g);
  if (!nums || nums.length < 2) return null;
  const [lat, lon] = nums.slice(0,2).map(x => parseFloat(x.replace(",", ".")));
  return Math.abs(lat) <= 90 && Math.abs(lon) <= 180 ? { lat, lon } : null;
}

// Lê a chuva falada (ou ditada pelo teclado) e devolve os lançamentos pra conferir antes de gravar.
// Entende: "dia 28, lote 11 15 milímetros, lote 13 12…", "hoje choveu 15 no lote 11 e 12 no 13",
// "ontem 20 mm em todos os lotes", "28 de dezembro lote 39 vinte e dois e meio", "27/12 lote 40 8,5".
// A data vale pros lotes seguintes até aparecer outra. `lotes` = nomes dos lotes da safra.
const MESES_FALA = ["janeiro","fevereiro","marco","abril","maio","junho","julho","agosto","setembro","outubro","novembro","dezembro"];
const NUM_FALA = { zero:0, um:1, uma:1, dois:2, duas:2, tres:3, quatro:4, cinco:5, seis:6, sete:7, oito:8, nove:9, dez:10,
  onze:11, doze:12, treze:13, quatorze:14, catorze:14, quinze:15, dezesseis:16, dezessete:17, dezoito:18, dezenove:19,
  vinte:20, trinta:30, quarenta:40, cinquenta:50, sessenta:60, setenta:70, oitenta:80, noventa:90, cem:100, cento:100 };
function lerChuvaFalada(texto, hoje, lotes) {
  const t = String(texto||"").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .replace(/(\d)\s*(?:virgula|ponto)\s*(\d)/g, "$1,$2")
    .replace(/(\d+)\s*\/\s*(\d+)(?:\s*\/\s*(\d{2,4}))?/g, (m,d,mo,y) => ` §data ${d} ${mo} ${y||0} `)
    .replace(/milimetros?|mm\b/g, " ")
    .replace(/[;:.!?]/g, " , ").replace(/,(?!\d)/g, " , ");
  const tk = t.split(/\s+/).filter(Boolean);
  // Junta número por extenso ("vinte e dois e meio") em um só número.
  const toks = [];
  for (let i = 0; i < tk.length; i++) {
    let w = tk[i];
    if (NUM_FALA[w] != null) {
      let v = NUM_FALA[w];
      while (tk[i+1] === "e" && (NUM_FALA[tk[i+2]] != null || tk[i+2] === "meio")) {
        v += tk[i+2] === "meio" ? 0.5 : NUM_FALA[tk[i+2]]; i += 2;
      }
      toks.push(String(v)); continue;
    }
    if (/^\d+(,\d+)?$/.test(w) && tk[i+1] === "e" && tk[i+2] === "meio") { toks.push(String(parseFloat(w.replace(",","."))+0.5)); i += 2; continue; }
    toks.push(w);
  }
  const ehNum = w => /^\d+([.,]\d+)?$/.test(w || "");
  const num = w => parseFloat(String(w).replace(",", "."));
  const numeroDoLote = nome => { const m = String(nome).match(/\d+/); return m ? m[0] : null; };
  const nomeLote = n => lotes.find(l => numeroDoLote(l) === String(+n)) || `Lote ${+n}`;
  const ehLoteConhecido = n => lotes.some(l => numeroDoLote(l) === String(+n));
  const fmt = d => `${String(d.getDate()).padStart(2,"0")}/${String(d.getMonth()+1).padStart(2,"0")}/${d.getFullYear()}`;
  const hoje0 = new Date(hoje.getFullYear(), hoje.getMonth(), hoje.getDate());
  const diaMes = (d, mo, y) => {            // sem ano: o mais recente que não passa de hoje
    let ano = y ? (y < 100 ? 2000 + y : y) : hoje0.getFullYear();
    let dt = new Date(ano, mo, d);
    if (!y && dt > hoje0) dt = new Date(ano - 1, mo, d);
    return dt;
  };
  let data = null, loteAtual = null, mmPendente = null;
  const itens = [], avisos = [];
  const emitir = (lote, mm) => {
    if (!(mm >= 0) || mm > 400) { avisos.push(`Não entendi o valor de chuva ${mm} (${lote === "*" ? "todos os lotes" : lote}).`); return; }
    const alvo = lote === "*" ? lotes : [nomeLote(lote)];
    alvo.forEach(l => itens.push({ data: data ? fmt(data) : null, lote: l, mm }));
  };
  for (let i = 0; i < toks.length; i++) {
    const w = toks[i], p = toks[i+1];
    if (w === "hoje") { data = hoje0; continue; }
    if (w === "ontem") { data = new Date(hoje0.getTime() - 86400000); continue; }
    if (w === "anteontem") { data = new Date(hoje0.getTime() - 2*86400000); continue; }
    if (w === "§data") { data = diaMes(+toks[i+1], +toks[i+2]-1, +toks[i+3]); i += 3; continue; }
    if (ehNum(w) && p === "de" && MESES_FALA.includes(toks[i+2])) {   // "28 de dezembro (de 2026)"
      const y = toks[i+3] === "de" && /^\d{4}$/.test(toks[i+4]) ? +toks[i+4] : 0;
      data = diaMes(+w, MESES_FALA.indexOf(toks[i+2]), y); i += y ? 4 : 2; continue;
    }
    if (w === "dia" && ehNum(p) && !(toks[i+2] === "de" && MESES_FALA.includes(toks[i+3]))) {
      const d = +p; let dt = new Date(hoje0.getFullYear(), hoje0.getMonth(), d);
      if (d > hoje0.getDate()) dt = new Date(hoje0.getFullYear(), hoje0.getMonth()-1, d);
      data = dt; i += 1; continue;
    }
    if (w === "todos" || w === "todas" || (w === "cada" && p === "lote")) {
      if (mmPendente != null) { emitir("*", mmPendente); mmPendente = null; } else loteAtual = "*";
      continue;
    }
    if ((w === "lote" || w === "lotes" || w === "talhao") && ehNum(p)) {
      i += 1;
      if (mmPendente != null && loteAtual == null) { emitir(p, mmPendente); mmPendente = null; }
      else loteAtual = p;
      continue;
    }
    if (ehNum(w)) {
      const prev = toks[i-1];
      // "15 no 13": número de lote conhecido logo depois de "no/na/do" com chuva esperando
      if (mmPendente != null && ["no","na","do","da","pro","pra"].includes(prev) && ehLoteConhecido(w)) { emitir(w, mmPendente); mmPendente = null; continue; }
      if (loteAtual != null) { emitir(loteAtual, num(w)); loteAtual = null; continue; }
      mmPendente = num(w); continue;
    }
  }
  if (loteAtual != null) avisos.push(`Faltou quanto choveu no ${loteAtual === "*" ? "conjunto de todos os lotes" : nomeLote(loteAtual)}.`);
  if (mmPendente != null) avisos.push(`Sobrou ${String(mmPendente).replace(".",",")} mm sem dizer de qual lote.`);
  // Data dita só no fim ("… em todos os lotes hoje") vale pro que veio antes dela; sem data nenhuma, hoje.
  if (itens.some(x => !x.data)) {
    if (data) itens.forEach(x => { if (!x.data) x.data = fmt(data); });
    else { itens.forEach(x => { if (!x.data) x.data = fmt(hoje0); }); avisos.push(`Não ouvi a data: coloquei hoje (${fmt(hoje0)}). Confira na lista.`); }
  }
  return { itens, avisos };
}

// Versão escura de uma cor (tema "Terra escura"), pras cores que vêm de dados (cultura, fornecedor)
// e não de estilo fixo. Mesma regra do conversor que gerou as cores de tema do index.html.
function corEscura(hex, tipo) {
  const m = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(String(hex||""));
  if (!m) return hex;
  let h = m[1].length === 3 ? m[1].split("").map(c=>c+c).join("") : m[1];
  const r = parseInt(h.slice(0,2),16)/255, g = parseInt(h.slice(2,4),16)/255, b = parseInt(h.slice(4,6),16)/255;
  const mx = Math.max(r,g,b), mn = Math.min(r,g,b), L = (mx+mn)/2, d = mx-mn;
  const S = d === 0 ? 0 : d / (1 - Math.abs(2*L - 1));
  let H = 0;
  if (d) H = (mx === r ? ((g-b)/d) % 6 : mx === g ? (b-r)/d + 2 : (r-g)/d + 4) / 6;
  if (H < 0) H += 1;
  const hsl = (hh, l, ss) => {
    const c = (1 - Math.abs(2*l - 1)) * ss, x = c * (1 - Math.abs((hh*6) % 2 - 1)), mm = l - c/2;
    const [a,bb,cc] = hh < 1/6 ? [c,x,0] : hh < 2/6 ? [x,c,0] : hh < 3/6 ? [0,c,x] : hh < 4/6 ? [0,x,c] : hh < 5/6 ? [x,0,c] : [c,0,x];
    return "#" + [a,bb,cc].map(v => Math.round((v+mm)*255).toString(16).padStart(2,"0")).join("");
  };
  const neutro = S < 0.2 || L > 0.97;
  if (tipo === "bg") {
    if (L >= 0.9 && neutro) return L >= 0.985 ? "#24211c" : L >= 0.95 ? "#28251f" : "#2c2822";
    if (L >= 0.8 && neutro) return "#34302a";
    if (L >= 0.8) return hsl(H, 0.17, Math.min(S, 0.45) * 0.6);
    return "#" + h;
  }
  if (tipo === "fg") {
    if (L >= 0.9) return "#" + h;
    if (neutro) return L < 0.3 ? "#ede6da" : L < 0.5 ? "#cfc7ba" : L < 0.72 ? "#a39c8f" : "#7a7367";
    if (L < 0.6) return hsl(H, 0.70, Math.min(S, 0.7));
    return "#" + h;
  }
  return "#" + h;
}

// Cor vinda de dado (cultura, grupo do estoque) no tema da tela: no escuro, a versão escura.
function tc(cor, tipo) {
  return document.documentElement.getAttribute("data-tema") === "escuro" ? corEscura(cor, tipo) : cor;
}

function loadLS(key, def) { try { const r=localStorage.getItem(key); return r?JSON.parse(r):def; } catch { return def; } }
function saveLS(key, d)   { try { localStorage.setItem(key, JSON.stringify(d)); } catch(e) {} }

// Migra preços de cotação do formato antigo (número único por produto) para o novo
// formato com dois vencimentos manuais ({v1, v2}). Idempotente: se já migrado, mantém.
function migrateVencPrecos(pricesObj) {
  const out = {};
  Object.entries(pricesObj || {}).forEach(([forn, prods]) => {
    const np = {};
    Object.entries(prods || {}).forEach(([prodKey, val]) => {
      np[prodKey] = (val && typeof val === "object") ? val : { v1: val || 0, v2: 0 };
    });
    out[forn] = np;
  });
  return out;
}

// Divide a categoria antiga "Sementes / TS" em duas: "Sementes" (só a semente em si,
// produtos que começam com "SEMENTE") e "TS" (tratamento de sementes, o resto).
// Idempotente — roda em todo carregamento, então também migra dados já salvos no
// localStorage sem perder nada que o usuário tenha editado ou adicionado.
function splitSementesTS(cultureData) {
  const nd = JSON.parse(JSON.stringify(cultureData));
  Object.values(nd).forEach(culture => {
    const idx = (culture.categories || []).findIndex(c => c.name === "Sementes / TS");
    if (idx === -1) return;
    const cat = culture.categories[idx];
    const sementes = (cat.products||[]).filter(p => p.produto.trim().toUpperCase().startsWith("SEMENTE"));
    const ts = (cat.products||[]).filter(p => !p.produto.trim().toUpperCase().startsWith("SEMENTE"));
    const novas = [];
    if (sementes.length) novas.push({ name:"Sementes", products:sementes });
    if (ts.length) novas.push({ name:"TS", products:ts });
    culture.categories.splice(idx, 1, ...novas);
  });
  return nd;
}

// O Firebase não guarda lista vazia: uma cultura sem categoria (ou categoria sem produto) volta
// de lá SEM o campo "categories"/"products". Aí qualquer "adicionar"/"importar" que fazia .push
// nessa lista quebrava o app inteiro ("Cannot read properties of undefined (reading 'push')").
// Esta função devolve uma cópia com as listas sempre presentes (e sem buracos), e toda alteração
// da Programação passa por ela antes.
function completarListasProg(dados) {
  if (!dados || typeof dados !== "object") return dados;
  const lista = x => (Array.isArray(x) ? x : (x && typeof x === "object" ? Object.values(x) : [])).filter(Boolean);
  const out = {};
  Object.entries(dados).forEach(([nome, cultura]) => {
    if (!cultura || typeof cultura !== "object") { out[nome] = cultura; return; }
    out[nome] = { ...cultura, categories: lista(cultura.categories).map(cat => ({ ...cat, products: lista(cat.products) })) };
  });
  return out;
}

// Renomeia uma categoria pelo nome antigo, se existir — idempotente, migra dados
// já salvos no localStorage junto com os dados padrão.
function renameCategoria(cultureData, oldName, newName) {
  const nd = JSON.parse(JSON.stringify(cultureData));
  Object.values(nd).forEach(culture => {
    (culture.categories || []).forEach(cat => { if (cat.name === oldName) cat.name = newName; });
  });
  return nd;
}

// ─────────────────────────────────────────────────────────────────────────────
// IMPORTAÇÃO DE PLANILHAS (Colheita)
// ─────────────────────────────────────────────────────────────────────────────
function newId() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 8); }

function normHeader(h) {
  return String(h ?? "").trim().toLowerCase()
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
}

function toNum(v) {
  if (v === "" || v == null) return 0;
  if (typeof v === "number") return v;
  let s = String(v).trim();
  if (!s) return 0;
  s = /,\d{1,2}$/.test(s) ? s.replace(/\./g, "").replace(",", ".") : s.replace(/,/g, "");
  const n = parseFloat(s);
  return isNaN(n) ? 0 : n;
}

// SheetJS converte datas em texto (ex.: "01/06/2026") para número de série do Excel
// ao ler planilhas/CSV; aqui devolvemos ao formato dd/mm/aaaa em vez de mostrar o serial cru.
function formatMaybeDate(v) {
  if (typeof v === "number" && v > 1000 && v < 100000 && typeof XLSX !== "undefined" && XLSX.SSF) {
    const d = XLSX.SSF.parse_date_code(v);
    if (d) return String(d.d).padStart(2,"0") + "/" + String(d.m).padStart(2,"0") + "/" + d.y;
  }
  return String(v ?? "").trim();
}

function sniffCsvDelimiter(text) {
  const firstLine = text.split(/\r\n|\n/)[0] || "";
  const commas = (firstLine.match(/,/g)||[]).length;
  const semis  = (firstLine.match(/;/g)||[]).length;
  return semis > commas ? ";" : ",";
}
// Parser CSV manual (em vez do parser embutido do SheetJS): o SheetJS tenta adivinhar
// datas em texto e assume o formato americano MM/DD/AAAA, trocando dia e mês silenciosamente
// para datas em formato brasileiro (ex.: "01/06/2026" virava 06/jan em vez de 01/jun).
// Mantendo tudo como texto puro evitamos essa ambiguidade — cada célula fica exatamente como
// foi digitada na planilha.
function parseCsvText(text) {
  text = text.replace(/^﻿/, "");
  const delim = sniffCsvDelimiter(text);
  const rows = [];
  let row = [], field = "", inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"') { if (text[i+1] === '"') { field += '"'; i++; } else inQuotes = false; }
      else field += c;
    } else if (c === '"') inQuotes = true;
    else if (c === delim) { row.push(field); field = ""; }
    else if (c === "\n") { row.push(field); rows.push(row); row = []; field = ""; }
    else if (c === "\r") { /* ignorado, tratado junto do \n */ }
    else field += c;
  }
  if (field.length || row.length) { row.push(field); rows.push(row); }
  const nonEmpty = rows.filter(r => r.some(c => String(c).trim() !== ""));
  if (!nonEmpty.length) return [];
  const headers = nonEmpty[0];
  return nonEmpty.slice(1).map(r => {
    const obj = {};
    headers.forEach((h,idx) => { obj[h] = r[idx] !== undefined ? r[idx].trim() : ""; });
    return obj;
  });
}

// Acha em que linha está o cabeçalho de verdade. Planilha bonita tem título, subtítulo e linha de
// instrução antes da tabela — e a nossa própria exportação de cotação tem —, então assumir que o
// cabeçalho é a primeira linha faz a importação ler "GC AGRO — COTAÇÃO" como nome de coluna e
// jogar a planilha inteira fora. Cabeçalho é a primeira linha com DUAS OU MAIS células
// preenchidas: título e instrução ocupam uma célula mesclada só, e por isso contam como uma.
function acharLinhaCabecalho(aoa) {
  const preenchidas = r => (r||[]).map(c => String(c==null?"":c).trim()).filter(Boolean);
  for (let i=0; i<Math.min(aoa.length, 30); i++) {
    if (preenchidas(aoa[i]).length < 2) continue;
    if (!aoa.slice(i+1).some(r => preenchidas(r).length)) continue;  // precisa ter dado embaixo
    return i;
  }
  return 0;
}
function readSpreadsheetRows(file) {
  const isCsv = /\.csv$/i.test(file.name);
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("Falha ao ler o arquivo."));
    reader.onload = (e) => {
      try {
        if (isCsv) { resolve(parseCsvText(e.target.result)); return; }
        const wb = XLSX.read(e.target.result, { type: "array" });
        const sheet = wb.Sheets[wb.SheetNames[0]];
        const aoa = XLSX.utils.sheet_to_json(sheet, { header:1, defval:"", blankrows:true });
        resolve(XLSX.utils.sheet_to_json(sheet, { defval: "", range: acharLinhaCabecalho(aoa) }));
      } catch (err) { reject(err); }
    };
    if (isCsv) reader.readAsText(file, "UTF-8");
    else reader.readAsArrayBuffer(file);
  });
}

// Lê um CSV grande em pedaços, sem nunca carregar o arquivo inteiro nem todas as colunas de
// cada linha na memória de uma vez. Um Agrofit de verdade tem uma linha por REGISTRO e dezenas
// de colunas por linha (classificação, bula, alvos biológicos etc.) que não usamos pra nada
// aqui — o parser antigo (FileReader.readAsText + parseCsvText) guardava o texto inteiro do
// arquivo E um objeto com TODAS essas colunas pra CADA linha antes de descartar as que não
// interessam, o que sozinho conseguia estourar a memória da aba e derrubar o navegador em
// arquivos de centenas de MB — mesmo sem nunca travar visivelmente antes disso (por isso um
// arquivo de teste de poucos MB processava rápido sem problema, mas um catálogo real, muito
// mais pesado, podia crashar a aba inteira). Aqui só guardamos nome + ingrediente ativo, linha
// a linha, direto no mapa já deduplicado — o resto nunca chega a existir como objeto.
async function lerCatalogoIAStreaming(file, aoProgredir) {
  const aliasesNome = ALIASES_ESTOQUE_INSUMOS.nome.map(normHeader);
  const aliasesIA = ALIASES_ESTOQUE_INSUMOS.ingredienteAtivo.map(normHeader);
  const leitor = file.stream().getReader();
  const decoder = new TextDecoder("utf-8");

  let headers = null, idxNome = -1, idxIA = -1;
  let delim = ",", delimDefinido = false, bufferInicial = "";
  let field = "", row = [], inQuotes = false, pendingQuote = false;
  let totalLinhas = 0;
  const porNome = new Map();

  function registrarLinha(cols) {
    if (idxNome < 0) return;
    const nome = String(cols[idxNome] ?? "").trim();
    const ia = idxIA >= 0 ? String(cols[idxIA] ?? "").trim() : "";
    if (!nome || !ia) return;
    const k = normalizarNome(nome);
    if (!porNome.has(k)) porNome.set(k, { nome, ias: [ia] });
    else {
      const g = porNome.get(k);
      if (nome.length > g.nome.length) g.nome = nome;
      const kIA = normalizarNome(ia);
      const iIgual = g.ias.findIndex(x => normalizarNome(x) === kIA || similaridadeNomes(x, ia) >= LIMIAR_MESMA_IA);
      if (iIgual < 0) g.ias.push(ia);
      else if (ia.length > g.ias[iIgual].length) g.ias[iIgual] = ia;
    }
  }
  function finalizarLinha() {
    row.push(field); field = "";
    if (headers === null) {
      headers = row.map(h => normHeader(h));
      idxNome = headers.findIndex(h => aliasesNome.includes(h));
      idxIA = headers.findIndex(h => aliasesIA.includes(h));
    } else { totalLinhas++; registrarLinha(row); }
    row = [];
  }
  function processarChar(c) {
    if (pendingQuote) {
      pendingQuote = false;
      if (c === '"') { field += '"'; return; }
      inQuotes = false;
    } else if (inQuotes) {
      if (c === '"') pendingQuote = true; else field += c;
      return;
    }
    if (c === '"') { inQuotes = true; return; }
    if (c === delim) { row.push(field); field = ""; }
    else if (c === "\n") finalizarLinha();
    else if (c === "\r") { /* ignorado, tratado junto do \n */ }
    else field += c;
  }
  function processarTexto(texto) { for (let i = 0; i < texto.length; i++) processarChar(texto[i]); }

  let bytesLidos = 0;
  let ultimoYield = Date.now();
  while (true) {
    const { value, done } = await leitor.read();
    if (done) {
      const cauda = decoder.decode();
      if (cauda) { if (!delimDefinido) { bufferInicial += cauda; } else processarTexto(cauda); }
      break;
    }
    bytesLidos += value.byteLength;
    let texto = decoder.decode(value, { stream: true }).replace(/^﻿/, "");
    if (!delimDefinido) {
      bufferInicial += texto;
      const nl = bufferInicial.indexOf("\n");
      if (nl >= 0 || bufferInicial.length > 200000) {
        delim = sniffCsvDelimiter(bufferInicial);
        delimDefinido = true;
        processarTexto(bufferInicial);
        bufferInicial = "";
      }
    } else processarTexto(texto);
    if (Date.now() - ultimoYield > 100) {
      if (aoProgredir) aoProgredir({ etapa: "lendo", feitas: bytesLidos, total: file.size });
      await new Promise(r => setTimeout(r, 0));
      ultimoYield = Date.now();
    }
  }
  if (!delimDefinido && bufferInicial) { delim = sniffCsvDelimiter(bufferInicial); processarTexto(bufferInicial); }
  if (field.length || row.length) finalizarLinha();

  const linhas = [...porNome.values()].map(g => g.ias.length === 1
    ? { nome: g.nome, ia: g.ias[0] }
    : { nome: g.nome, ia: g.ias.join("  |  "), amb: true });
  return { linhas, totalLinhas };
}

function mapRowByAliases(row, aliasMap) {
  const normRow = {};
  Object.keys(row).forEach(k => { normRow[normHeader(k)] = row[k]; });
  const out = {};
  Object.entries(aliasMap).forEach(([field, aliases]) => {
    for (const alias of aliases) {
      if (normRow[alias] !== undefined && normRow[alias] !== "") { out[field] = normRow[alias]; break; }
    }
  });
  return out;
}

async function importSpreadsheet(file, aliasMap, buildRecord, setRecords, onDone) {
  try {
    const rows = await readSpreadsheetRows(file);
    let imported = 0, skipped = 0;
    const novos = [];
    rows.forEach(row => {
      const rec = buildRecord(mapRowByAliases(row, aliasMap));
      if (rec) { novos.push(rec); imported++; } else { skipped++; }
    });
    if (novos.length) setRecords(rs => [...rs, ...novos]);
    onDone(imported ? `✅ ${imported} registro(s) importado(s)${skipped ? `, ${skipped} linha(s) ignorada(s)` : ""}.` : "⚠ Nenhum registro reconhecido. Verifique os nomes das colunas.");
  } catch (err) {
    onDone(`❌ Erro ao importar: ${err.message}`);
  }
}

const ALIASES_COLHEITA = {
  lote:     ["lote","talhao","campo","area_nome","area_talhao","lote_fazenda"],
  cultura:  ["cultura","culture","cultivo"],
  data:     ["data","data_colheita","dia"],
  area_ha:  ["area_ha","area","area_colhida","ha","hectares"],
  sacas:    ["sacas","sc","sacas_colhidas","quantidade_sacas","sc_60kg","qtd_sacas"],
  kg:       ["kg","quilos","peso_kg","kg_colhidos"],
  umidade:  ["umidade","umidade_pct","umidade_percent","umid"],
  pmg:      ["pmg","peso_mil_graos","peso_de_mil_graos","pmg_g"],
  obs:      ["obs","observacao","observacoes"],
};
// Indexa os lotes do Planejamento de Campo (Verão + Safrinha) por nome, para a
// Colheita resolver cultura/área/previsão automaticamente a partir do lote escolhido.
function makeLoteResolver(planVerao, planSafrinha) {
  const index = {};
  planVerao.forEach(r => { if (r.lote) index[r.lote.trim().toLowerCase()] = { loteId:r.id, tipo:"verao", lote:r.lote, cultura:r.cultura, areaHa:r.area, previsaoColheita:r.previsaoColheita, variedade:r.variedade, populacao:r.populacao, dataPlantio:r.dataPlantio }; });
  planSafrinha.forEach(r => { if (r.lote) index[r.lote.trim().toLowerCase()] = { loteId:r.id, tipo:"inv", lote:r.lote, cultura:r.cultura, areaHa:r.area, previsaoColheita:r.previsaoColheita, variedade:r.variedade, populacao:r.populacao, dataPlantio:r.dataPlantio }; });
  return (loteNome) => index[String(loteNome||"").trim().toLowerCase()] || null;
}

function buildColheitaRecord(m, safraAtiva, resolveLote) {
  const loteNome = String(m.lote||"").trim();
  if (!loteNome && !m.cultura) return null;
  const found = loteNome ? resolveLote(loteNome) : null;
  const areaHa = m.area_ha != null ? toNum(m.area_ha) : (found ? found.areaHa : 0);
  const sacas = m.sacas != null ? toNum(m.sacas) : (m.kg != null ? toNum(m.kg) / 60 : 0);
  return { id:newId(), safra:safraAtiva, tipo: found ? found.tipo : "verao",
    loteId: found ? found.loteId : null, lote: loteNome || (found ? found.lote : ""),
    cultura: String(m.cultura || (found ? found.cultura : "")).trim(),
    variedade: found ? found.variedade||"" : "", populacao: found ? found.populacao||0 : 0, dataPlantio: found ? found.dataPlantio||"" : "",
    previsaoColheita: found ? found.previsaoColheita : "",
    data:formatMaybeDate(m.data), areaHa, sacas, umidade:toNum(m.umidade), pmg:toNum(m.pmg), obs:String(m.obs||"").trim() };
}

// Importação de produtos da Programação a partir de planilha — por exemplo a programação
// exportada de outro app, que tem as mesmas categorias. A cultura vem da coluna quando existir;
// senão, tudo entra na cultura aberta.
const ALIASES_PROG_PRODUTO = {
  cultura:          ["cultura","lavoura"],
  categoria:        ["categoria","grupo","tipo","classe"],
  produto:          ["produto","nome","item","insumo","descricao"],
  ingredienteAtivo: ["ingrediente_ativo","ia","i_a","principio_ativo","formula"],
  dose:             ["dose","dose_ha","dose_por_ha","dosagem"],
  kgHa:             ["kg_semente_ha","kg_sementeha","kg_semente","kgha"],
  area:             ["area","area_ha","hectares","ha"],
  qtd:              ["qtd","quantidade","quantidade_total"],
  unidade:          ["unidade","unid","un"],
  fase:             ["fase","epoca","momento","aplicacao"],
  obs:              ["obs","observacao","observacoes"],
  preco:            ["preco","preco_ref","preco_referencia","preco_unitario","valor","preco_unit","ref"],
};
// Casa o nome da categoria da planilha com as categorias do app, aceitando o nome curto que
// outros sistemas usam ("Herbicidas" em vez de "Herbicidas - Dessecação e Pós", "Óleos" em vez de
// "Óleos / Adjuvantes"). Sem correspondência, devolve null e a linha é reportada, não chutada.
function casarCategoriaProg(nomeCategoria, categoriasExistentes) {
  const alvo = normalizarNome(nomeCategoria);
  if (!alvo) return null;
  const exato = categoriasExistentes.find(c => normalizarNome(c) === alvo);
  if (exato) return exato;
  const parciais = categoriasExistentes.filter(c => {
    const n = normalizarNome(c);
    return n.startsWith(alvo) || alvo.startsWith(n.split(" ")[0]);
  });
  return parciais.length === 1 ? parciais[0] : null;
}
const ALIASES_ESTOQUE_INSUMOS = {
  categoria:       ["categoria","grupo","tipo"],
  nome:            ["nome","produto","item","insumo","marca_comercial"],
  ingredienteAtivo:["ingrediente_ativo","ia","i_a","principio_ativo","formula"],
  unidade:         ["unidade","unid","un"],
  quantidade:      ["quantidade","qtd","estoque","saldo","quantidade_atual"],
  valorTotal:      ["valor_total","valor","total","valor_r"],
  obs:             ["obs","observacao","observacoes"],
};
// Procura o ingrediente ativo de um produto pelo nome, em três fontes, nesta ordem: o catálogo
// importado (Agrofit), o estoque de insumos e os próprios produtos da Programação que já têm o
// I.A. preenchido. O casamento é pelo nome normalizado; não achando igual, aceita um único
// candidato que comece pelo nome digitado (ou o contrário) — com mais de um candidato fica sem
// preencher, porque chutar entre "Premio" e "Premio Plus" seria pior que deixar vazio.
// Nome no padrão "A / B" (dois produtos na mesma linha) procura cada parte e junta os dois I.A.
// Procura o ingrediente ativo de um nome nas fontes, em ordem ({fonte, mapa, ambiguos}).
// Devolve {ia, fonte} quando tem certeza, ou null quando não achou / o nome é ambíguo — nunca
// chuta. A única flexibilidade além do nome igual é a marca da empresa na frente
// ("NutriNicomomag" = "Nicomomag"), a mesma regra estreita usada pra juntar produto na cotação.
function acharIA(nome, fontes) {
  const chave = normalizarNome(nome);
  if (!chave) return null;
  for (const f of fontes) {
    if (f.ambiguos.has(chave)) return null; // nome registrado com ingredientes diferentes
    const direto = f.mapa.get(chave);
    if (direto) return { ia: direto, fonte: f.fonte };
  }
  for (const f of fontes) {
    const candidatos = [];
    f.mapa.forEach((ia, k) => { if (mesmoProdutoQuaseIgual(k, chave)) candidatos.push(ia); });
    const unicos = [...new Set(candidatos.map(normalizarNome))];
    if (unicos.length === 1) return { ia: candidatos[0], fonte: f.fonte + " (marca)" };
  }
  return null;
}
// Nome no padrão "A / B" (dois produtos na mesma linha) só é preenchido quando as DUAS partes
// forem encontradas — meio ingrediente ativo é pior que nenhum.
function buscarIngredienteAtivo(nome, fontes) {
  const partes = (nome||"").split("/").map(s=>s.trim()).filter(Boolean);
  if (partes.length > 1) {
    const achados = partes.map(p => acharIA(p, fontes));
    if (achados.some(a => !a)) return null;
    const ias = [...new Set(achados.map(a => a.ia))];
    return { ia: ias.join(" / "), fonte: achados[0].fonte };
  }
  return acharIA(nome, fontes);
}
// Similaridade entre dois nomes por bigramas (coeficiente de Dice) — só pra RANQUEAR sugestões
// pro usuário escolher, nunca pra preencher sozinho. É mais tolerante que mesmoProdutoQuaseIgual
// de propósito: pega "Aprove" perto de "Aprove Xpro", ou um erro de digitação, mesmo quando não
// bate a regra estreita de casamento automático.
function bigramas(str) {
  const s = normalizarNome(str);
  const out = [];
  for (let i=0; i<s.length-1; i++) out.push(s.slice(i,i+2));
  return out;
}
function similaridadeNomes(a, b) {
  const ga = bigramas(a), gb = bigramas(b);
  if (!ga.length || !gb.length) return 0;
  const restante = new Map();
  gb.forEach(g => restante.set(g, (restante.get(g)||0)+1));
  let inter = 0;
  ga.forEach(g => { const c = restante.get(g); if (c>0) { inter++; restante.set(g, c-1); } });
  return (2*inter) / (ga.length + gb.length);
}
// Até 3 produtos do catálogo parecidos com um nome que não teve casamento seguro — pro usuário
// escolher na prévia, em vez de digitar do zero. Só o catálogo (não estoque/Programação) porque é
// a fonte com mais volume; exclui os ambíguos, que já são incerteza demais sozinhos.
const LIMIAR_SUGESTAO = 0.35;
// Acima disso, duas descrições de ingrediente ativo contam como "o mesmo produto escrito
// diferente" (pontuação, ordem das palavras, concentração) em vez de composição realmente
// diferente. Mais alto que LIMIAR_SUGESTAO de propósito: aqui a decisão de mesclar é automática
// (não passa por um clique meu), então tem que ser bem mais rigorosa pra não juntar dois produtos
// que só por acaso têm texto parecido.
const LIMIAR_MESMA_IA = 0.72;
function candidatosCatalogo(nome, disponiveis) {
  return disponiveis
    .map(i => ({ nome:i.nome, ia:i.ia, score: similaridadeNomes(nome, i.nome) }))
    .filter(c => c.score >= LIMIAR_SUGESTAO)
    .sort((a,b) => b.score-a.score);
}
function sugerirDoCatalogo(nome, catalogoIA) {
  const disponiveis = catalogoIA.filter(i => !i.amb);
  const diretas = candidatosCatalogo(nome, disponiveis);
  // Nome no padrão "A / B" (ex: "Prêmio / Shenzi"): comparar a string toda com o catálogo dá
  // score baixo, porque o catálogo tem os produtos separados. Sugere cada parte por si e combina
  // — a confiança da combinação é a da parte mais fraca, pra não empurrar um par ruim só porque a
  // outra metade bateu muito bem.
  const partes = String(nome||"").split("/").map(s=>s.trim()).filter(Boolean);
  let combinadas = [];
  if (partes.length > 1) {
    const porParte = partes.map(p => candidatosCatalogo(p, disponiveis).slice(0,2));
    if (porParte.every(lista => lista.length>0)) {
      const combos = [];
      const montar = (idx, acc, scoreMin) => {
        if (idx === porParte.length) { combos.push({ acc, scoreMin }); return; }
        porParte[idx].forEach(c => montar(idx+1, [...acc, c], Math.min(scoreMin, c.score)));
      };
      montar(0, [], 1);
      combinadas = combos.map(({acc,scoreMin}) => ({
        nome: acc.map(c=>c.nome).join(" / "),
        ia: [...new Set(acc.map(c=>c.ia))].join(" / "),
        score: scoreMin,
      }));
    }
  }
  const porRotulo = new Map();
  [...combinadas, ...diretas].forEach(c => {
    const atual = porRotulo.get(c.nome);
    if (!atual || c.score > atual.score) porRotulo.set(c.nome, c);
  });
  return [...porRotulo.values()].sort((a,b)=>b.score-a.score).slice(0,3);
}
function buildInsumoEstoqueRecord(m) {
  const nome = String(m.nome||"").trim();
  if (!nome) return null;
  const categoria = GRUPOS_ESTOQUE_INSUMOS.find(c => normalizarNome(c)===normalizarNome(m.categoria||"")) || GRUPOS_ESTOQUE_INSUMOS[0];
  const quantidade = toNum(m.quantidade);
  const valorTotal = toNum(m.valorTotal);
  return { id:newId(), categoria, nome, ingredienteAtivo:String(m.ingredienteAtivo||"").trim(), unidade:String(m.unidade||"kg").trim(),
    quantidade, custoMedio: (valorTotal && quantidade) ? valorTotal/quantidade : 0,
    vencimento:"", obs:String(m.obs||"").trim() };
}
// Importação de Compras a partir de planilha (ex: fechamento devolvido pelo grupo de compras).
// Categoria e safra vêm do lugar onde o usuário está navegando (pasta atual em Compras), não
// da planilha — evita confundir com as sub-categorias de defensivo que aparecem na exportação
// da Cotação (Herbicidas, Fungicidas...), que não batem com as categorias de Compras.
const ALIASES_COMPRAS = {
  produto:       ["produto","nome","item"],
  // Não vira campo do lançamento de compra: serve pra casar a compra com o produto da
  // Programação quando o nome comprado é outro (comprei "Tecnup" onde planejei "Roundup").
  ingredienteAtivo: ["ingrediente_ativo","ia","i_a","principio_ativo","formula"],
  unidade:       ["unidade","unid"],
  quantidade:    ["quantidade","qtd"],
  precoUnitario: ["preco_fechado","preco_unitario","preco","preco_unit"],
  valorTotal:    ["valor_total","valor","total"],
  fornecedor:    ["fornecedor","revenda"],
  data:          ["data","data_compra"],
  vencimento:    ["vencimento","venc"],
  obs:           ["obs","observacao","observacoes"],
  tratamento:    ["tratamento"],
};
// Unidade de uma compra quando a planilha não traz a coluna e não dá pra puxar da Programação.
// Sai da pasta em que a compra está entrando: Químicos é quase tudo líquido, Adubação vai em
// tonelada, Semente em bag. Antes o padrão era "TN" pra qualquer pasta, o que lançava defensivo
// líquido como tonelada.
function unidadePadraoCompra(categoria) {
  const c = String(categoria||"");
  return c.startsWith("Adubação") ? "TN" : c.startsWith("Sementes") ? "bag" : "L";
}
// Compras que existiam numa cópia antiga (ponto de retorno ou cópia automática do servidor) e não
// existem mais na lista atual. Serve pra recuperar só o que sumiu, sem trocar a lista inteira pela
// cópia — restaurar a lista inteira apagaria tudo o que foi lançado depois que a cópia foi feita.
// Fica de fora o que já está na lista de outro jeito: mesmo id; lançamento automático da
// Programação cuja origem já foi relançada; ou mesma compra relançada à mão (mesma safra, pasta,
// produto, quantidade e valor). Quando a mesma compra está em várias cópias, vale a mais recente.
function compraConteudoChave(r) {
  return [r.safra, r.categoria, normalizarNome(r.produto),
    Math.round((Number(r.quantidade)||0)*1000), Math.round((Number(r.valorTotal)||0)*100)].join("|");
}
// Mesma chave sem a safra: a compra é a mesma mesmo que a safra tenha sido renomeada depois.
function compraConteudoSemSafra(r) {
  return compraConteudoChave({ ...r, safra:"" });
}
// Correção única (21/10/2026): as compras da safra atual tinham ficado gravadas com o nome da
// safra anterior — a que foi encerrada pra abrir a atual —, e a tela, que mostra só a safra
// atual, deixava elas de fora. Passa pra safra atual tudo que está com o nome da última safra
// encerrada ou com um nome que não é de safra nenhuma. Safras encerradas mais antigas ficam
// como estão. Cópia de compra que já está na safra atual fica guardada com o nome antigo, pra
// não somar duas vezes. Nada é apagado.
const MARCA_MIGRACAO_COMPRAS = "comprasParaSafraAtual_2110";
function migrarComprasParaSafraAtual(compras, ativa, arquivadas) {
  const lista = Array.isArray(compras) ? compras : Object.values(compras||{});
  const nomesArq = (Array.isArray(arquivadas) ? arquivadas : Object.values(arquivadas||{}))
    .map(a => a && a.nome).filter(Boolean);
  const ultimaEncerrada = nomesArq[nomesArq.length-1];
  const encerradasAntigas = new Set(nomesArq.filter(n => n!==ultimaEncerrada && n!==ativa));
  const naAtual = new Set(lista.filter(r => r && r.safra===ativa).map(compraConteudoSemSafra));
  let movidas = 0;
  const nova = lista.map(r => {
    if (!r || r.safra===ativa || encerradasAntigas.has(r.safra)) return r;
    const k = compraConteudoSemSafra(r);
    if (naAtual.has(k)) return r;
    naAtual.add(k); movidas++;
    return { ...r, safra: ativa };
  });
  return { lista: nova, movidas };
}
// O app começa na safra atual: compra com nome de safra que não é a atual nem uma safra
// encerrada (arquivada) é desta safra e passa pra ela sozinha. Se já existe uma igual na safra
// atual (mesma pasta, produto, quantidade e valor), é cópia e sai — era o que fazia o total dobrar.
function acertarSafraDasCompras(compras, ativa, encerradas) {
  const lista = (Array.isArray(compras) ? compras : Object.values(compras||{})).filter(Boolean);
  const fechadas = new Set(encerradas || []);
  const naAtual = new Set(lista.filter(r => r.safra===ativa).map(compraConteudoSemSafra));
  let movidas = 0, removidas = 0;
  const nova = [];
  lista.forEach(r => {
    if (r.safra===ativa || fechadas.has(r.safra)) { nova.push(r); return; }
    const k = compraConteudoSemSafra(r);
    if (naAtual.has(k)) { removidas++; return; }
    naAtual.add(k); movidas++;
    nova.push({ ...r, safra: ativa });
  });
  return { lista: nova, movidas, removidas };
}
// Mês de vencimento de uma compra (o vencimento fica no campo obs): "2027-04"; "pago" quando é à
// vista / já pago; "sem" quando não tem vencimento que dê pra ler.
function chaveVencimentoCompra(r) {
  const d = parseDataBR(r && r.obs);
  if (d) return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,"0")}`;
  return /vista|pago|bonif/i.test((r && r.obs) || "") ? "pago" : "sem";
}
// Situação de pagamento de uma compra: "pago" quando é à vista / já pago OU quando a data de
// vencimento já passou (conta vencida é conta paga); "apagar" quando vence hoje ou depois;
// "sem" quando não tem vencimento que dê pra ler.
function situacaoPagamentoCompra(r, hoje = new Date()) {
  const d = parseDataBR(r && r.obs);
  if (d) return d < new Date(hoje.getFullYear(), hoje.getMonth(), hoje.getDate()) ? "pago" : "apagar";
  return /vista|pago|bonif/i.test((r && r.obs) || "") ? "pago" : "sem";
}
function rotuloVencimentoCompra(k) {
  if (k === "pago") return "À vista / já pago / bonificação";
  if (k === "sem") return "Sem vencimento";
  const MESES = ["Janeiro","Fevereiro","Março","Abril","Maio","Junho","Julho","Agosto","Setembro","Outubro","Novembro","Dezembro"];
  return `${MESES[+k.slice(5) - 1]} ${k.slice(0, 4)}`;
}
function comprasSumidas(atuais, fontes) {
  const lista = x => Array.isArray(x) ? x : Object.values(x||{});
  const atuaisArr = lista(atuais).filter(Boolean);
  const ids = new Set(atuaisArr.map(r => r.id).filter(Boolean));
  const origens = new Set(atuaisArr.map(r => r.origemProg).filter(Boolean));
  const conteudos = new Set(atuaisArr.map(compraConteudoSemSafra));
  const achadas = new Map();
  [...fontes].sort((a,b) => String(b.quando).localeCompare(String(a.quando))).forEach(f => {
    lista(f.compras).forEach(r => {
      if (!r || typeof r !== "object" || !String(r.produto||"").trim()) return;
      const chave = r.id || ("sem-id|" + compraConteudoChave(r));
      if (achadas.has(chave) || ids.has(r.id)) return;
      if (r.origemProg && origens.has(r.origemProg)) return;
      if (conteudos.has(compraConteudoSemSafra(r))) return;
      achadas.set(chave, { chave, rec: r, fonte: f.rotulo, quando: f.quando });
    });
  });
  return [...achadas.values()];
}
function buildCompraRecord(m, categoria, safra) {
  const produto = String(m.produto||"").trim();
  if (!produto) return null;
  const quantidade = toNum(m.quantidade);
  let precoUnitario = toNum(m.precoUnitario);
  const valorTotalInformado = toNum(m.valorTotal);
  if (!precoUnitario && valorTotalInformado && quantidade) precoUnitario = valorTotalInformado/quantidade;
  return { id:newId(), safra, categoria, produto,
    unidade: String(m.unidade||"").trim() || unidadePadraoCompra(categoria), quantidade,
    precoUnitario, valorTotal: valorTotalInformado || precoUnitario*quantidade,
    // Data da compra: a da planilha, quando ela traz; senão o dia da importação. Não confundir com
    // o Vencimento (data de pagamento), que continua vindo da planilha.
    fornecedor: String(m.fornecedor||"").trim(), data: String(m.data||"").trim() || new Date().toLocaleDateString("pt-BR"),
    obs: String(m.vencimento||m.obs||"").trim(), tratamento: String(m.tratamento||"").trim() };
}
function addRecord(setRecords, rec) { setRecords(rs => [...rs, { id:newId(), ...rec }]); }
function deleteRecord(setRecords, id) { setRecords(rs => rs.filter(r => r.id !== id)); }
function updateRecordField(setRecords, id, field, value, numeric=false) {
  setRecords(rs => rs.map(r => r.id === id ? { ...r, [field]: numeric ? parseNumBR(value) : value } : r));
}

// ─────────────────────────────────────────────────────────────────────────────
// DADOS INICIAIS — SAFRA VERÃO
// ─────────────────────────────────────────────────────────────────────────────
const INITIAL_DATA_VERAO = {
  Soja: {
    area: 957, ativo: true,
    op_costs: { PLANTIO:300, "APLICAÇÕES":300, FRETE:150, COLHEITA:300, "INVESTIMENTO SOLO":490 },
    categories: [
      { name:"Adubação", products:[
        { produto:"Yara Basa", dose:0.125, area:957, fase:"Plantio", obs:"Adubação média", preco_unit:4530, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"NPK", revenda:"Yara", vencimento:"30/10/2025" },
        { produto:"Kcl", dose:0.22, area:957, fase:"Plantio", obs:"Preço médio", preco_unit:2850, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Cloreto de Potássio", revenda:"Yara", vencimento:"30/10/2025" },
        { produto:"Fort C", dose:179, area:957, fase:"Diluído", obs:"Áreas fracas 11/13", preco_unit:0.65, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Cálcio", revenda:"Valoriza", vencimento:"30/10/2025" },
        { produto:"Calcário", dose:1, area:957, fase:"Diluído", obs:"Posto Fazenda", preco_unit:205, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Calcário", revenda:"Calcário Noroeste", vencimento:"30/04/2025" },
        { produto:"Gesso", dose:0.6, area:957, fase:"Diluído", obs:"Posto Fazenda", preco_unit:208, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Sulfato de Cálcio", revenda:"Calcário Noroeste", vencimento:"30/04/2025" },
        { produto:"Tecno B10 (ULEXITA)", dose:10, area:957, fase:"Diluído", obs:"", preco_unit:4.4, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Boro", revenda:"Plano Agronegócios", vencimento:"30/04/2026" },
      ]},
      { name:"Sementes / TS", products:[
        { produto:"SEMENTE SOJA", dose:0, area:957, fase:"", obs:"MÉDIA", preco_unit:582, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"", revenda:"", vencimento:"" },
        { produto:"Endofuse", dose:0.03, area:957, fase:"100 kg sem.", obs:"", preco_unit:7550, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Flupiram", revenda:"Valoriza", vencimento:"30/09/2025" },
        { produto:"Auras", dose:0.2, area:957, fase:"100 kg sem.", obs:"", preco_unit:430, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Azoxistrobina", revenda:"Terrena", vencimento:"30/04/2026" },
        { produto:"Raiz F Plus", dose:0.2, area:957, fase:"100 kg sem.", obs:"850 hectares", preco_unit:420, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Auxinas", revenda:"Germinar", vencimento:"30/04/2026" },
        { produto:"Aveo", dose:0.02, area:840, fase:"100 kg sem.", obs:"EXCETO B5830", preco_unit:5500, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Sedaxane", revenda:"Valoriza", vencimento:"30/04/2026" },
      ]},
      { name:"Kit Sulco", products:[
        { produto:"Azos", dose:2, area:957, fase:"doses", obs:"2 doses", preco_unit:4.35, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Azospirillum", revenda:"Nascente", vencimento:"30/04/2026" },
        { produto:"Nodugran", dose:10, area:957, fase:"doses", obs:"10 DOSES", preco_unit:1.28, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Bradyrhizobium", revenda:"Produttiva", vencimento:"30/04/2026" },
        { produto:"Torpeno (Trichoderma)", dose:0.12, area:957, fase:"", obs:"", preco_unit:200, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Trichoderma", revenda:"Produttiva", vencimento:"30/04/2026" },
      ]},
      { name:"Herbicidas - Dessecação e Pós", products:[
        { produto:"Roundup Wg / Tecnup", dose:5, area:1100, fase:"", obs:"Preço médio", preco_unit:28.96, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Glifosato", revenda:"Trisolo / Adm", vencimento:"30/04/2026" },
        { produto:"Pôquer", dose:1.5, area:960, fase:"", obs:"980 l em estoque", preco_unit:33.5, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Cletodim", revenda:"Terrena", vencimento:"30/04/2026" },
        { produto:"Diquat", dose:2, area:957, fase:"", obs:"Dessecação Colheita", preco_unit:22.5, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Diquat", revenda:"Plantar", vencimento:"30/04/2026" },
        { produto:"Glufosinato (offroad)", dose:2, area:960, fase:"", obs:"Dessecação pós sojas CE", preco_unit:18.6, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Glufosinato", revenda:"ADM", vencimento:"30/04/2026" },
        { produto:"Dual Gold", dose:1, area:600, fase:"", obs:"Irrigado + sequeiro", preco_unit:55, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"S-Metolacloro", revenda:"Nascente", vencimento:"30/04/2026" },
        { produto:"Prêmio", dose:0.05, area:957, fase:"Dessecação", obs:"Área Total", preco_unit:490, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Clorantraniliprole", revenda:"Produttiva", vencimento:"30/04/2026" },
      ]},
      { name:"Foliares", products:[
        { produto:"Octaborato (Nutry bor)", dose:2, area:957, fase:"", obs:"500 kg em estoque", preco_unit:15.2, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Boro", revenda:"Valoriza", vencimento:"30/04/2026" },
        { produto:"Nutry NiCoMo", dose:0.15, area:957, fase:"V3/V6/R1", obs:"3 x 50 g", preco_unit:208, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Ni+Co+Mo", revenda:"Produttiva", vencimento:"30/04/2026" },
        { produto:"Aminogran", dose:0.3, area:1666.7, fase:"", obs:"Pré stress", preco_unit:42.15, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Aminoácidos", revenda:"Valence", vencimento:"30/04/2026" },
        { produto:"Map Purificado (Fluid P)", dose:1, area:1500, fase:"", obs:"", preco_unit:23, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Fósforo", revenda:"Valoriza", vencimento:"30/04/2026" },
        { produto:"Max K 400", dose:1.5, area:820, fase:"R5.1", obs:"Enchimento", preco_unit:17.6, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Potássio", revenda:"Produttiva", vencimento:"30/04/2026" },
        { produto:"Utrisha", dose:0.333, area:380, fase:"", obs:"Irrigado", preco_unit:340, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Methylobacterium", revenda:"Valoriza", vencimento:"30/09/2025" },
        { produto:"Combat Duo", dose:0.3, area:1666.7, fase:"", obs:"Mildio", preco_unit:73.09, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Bacillus", revenda:"Valence", vencimento:"30/04/2026" },
      ]},
      { name:"Fungicidas", products:[
        { produto:"Score", dose:0.2, area:1540, fase:"V2", obs:"Área total vegetativo", preco_unit:79, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Difenoconazol", revenda:"Nascente", vencimento:"30/04/2026" },
        { produto:"Vessarya", dose:0.6, area:583.3, fase:"V6", obs:"Add Difeno", preco_unit:163, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Piraclostrobina+Fluxapiroxade", revenda:"Valoriza", vencimento:"30/09/2025" },
        { produto:"Belyan", dose:0.6, area:483.3, fase:"R1", obs:"", preco_unit:220, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Benzovindiflupir+Azoxistrobina", revenda:"Terrena", vencimento:"30/10/2025" },
        { produto:"Fox Xpro", dose:0.5, area:500, fase:"R1", obs:"", preco_unit:260, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Bixafen+Trifloxistrobina", revenda:"Agro Brasil", vencimento:"30/10/2025" },
        { produto:"Excalia Max", dose:0.5, area:670, fase:"R5.1", obs:"", preco_unit:220, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Fluxapiroxade+Piraclostrobina", revenda:"Terrena", vencimento:"30/10/2025" },
        { produto:"Approve", dose:1, area:950, fase:"", obs:"Mofo", preco_unit:135, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Tiofanato-metílico", revenda:"Terrena", vencimento:"30/10/2025" },
        { produto:"Unizeb Gold", dose:3, area:1000, fase:"R1", obs:"", preco_unit:31.5, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Mancozebe", revenda:"Produttiva", vencimento:"30/04/2026" },
        { produto:"Accuracy", dose:0.75, area:957, fase:"", obs:"Biológico vegetativo", preco_unit:36, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Bacillus subtilis", revenda:"Valoriza", vencimento:"30/09/2025" },
      ]},
      { name:"Inseticidas", products:[
        { produto:"Prêmio // Shenzi", dose:0.1, area:957, fase:"Veg/Rep", obs:"2 x geral", preco_unit:490, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Clorantraniliprole", revenda:"Produttiva", vencimento:"30/04/2026" },
        { produto:"Expedition", dose:0.3, area:1200, fase:"", obs:"", preco_unit:162, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Bifentrina+Imidacloprido", revenda:"Valoriza", vencimento:"30/09/2025" },
        { produto:"Platinum Neo", dose:0.3, area:1333.3, fase:"", obs:"", preco_unit:132, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Tiametoxam+Lambda-cialotrina", revenda:"Adm", vencimento:"30/04/2026" },
        { produto:"Vivantha", dose:0.06, area:960, fase:"", obs:"60 g dose", preco_unit:390, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Ciantraniliprole", revenda:"Adm", vencimento:"30/04/2026" },
        { produto:"Curbix", dose:0.75, area:700, fase:"", obs:"", preco_unit:90, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Sulfoxaflor", revenda:"Agro Brasil", vencimento:"30/09/2025" },
        { produto:"Pirate", dose:0.75, area:266.7, fase:"", obs:"Tripes", preco_unit:85, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Clorfenapir", revenda:"Terrena", vencimento:"30/10/2025" },
      ]},
      { name:"Óleos / Adjuvantes", products:[
        { produto:"Khrom Oil", dose:0.25, area:1000, fase:"Dessecação", obs:"", preco_unit:37, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Óleo Mineral", revenda:"Produttiva", vencimento:"30/04/2026" },
        { produto:"TA 35 Ultra", dose:0.15, area:2000, fase:"Dessecação", obs:"", preco_unit:65, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Adjuvante", revenda:"Trisolo", vencimento:"30/04/2026" },
        { produto:"TA 35 Gold", dose:0.15, area:5000, fase:"Herb/fung", obs:"", preco_unit:65, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Adjuvante", revenda:"Trisolo", vencimento:"30/04/2026" },
      ]},
    ]
  },
  Feijão: {
    area: 136.5, ativo: true,
    op_costs: { PLANTIO:300, "APLICAÇÕES":500, FRETE:100, COLHEITA:300, "INVESTIMENTO SOLO":490 },
    categories: [
      { name:"Adubação", products:[
        { produto:"Map", dose:0.15, area:136.5, fase:"Plantio", obs:"", preco_unit:4690, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"MAP", revenda:"ADM", vencimento:"30/11/2024" },
        { produto:"Kcl", dose:0.21, area:136.5, fase:"Plantio", obs:"Preço médio", preco_unit:2850, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Cloreto de Potássio", revenda:"Yara", vencimento:"30/10/2025" },
        { produto:"Calcário", dose:1, area:136.5, fase:"Pré plantio", obs:"Posto Fazenda", preco_unit:205, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Calcário", revenda:"Calcário Noroeste", vencimento:"30/04/2025" },
        { produto:"Gesso", dose:0.6, area:136.5, fase:"Pré plantio", obs:"Posto Fazenda", preco_unit:208, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Sulfato de Cálcio", revenda:"Calcário Noroeste", vencimento:"30/04/2025" },
        { produto:"Uréia Mosaic / Tocantins", dose:0.22, area:136.5, fase:"", obs:"Preço médio", preco_unit:3320, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Nitrogênio", revenda:"ADM / Lécio", vencimento:"15/07/2025" },
        { produto:"Fort C", dose:179, area:136.5, fase:"", obs:"Diluido", preco_unit:0.65, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Cálcio", revenda:"Valoriza", vencimento:"30/10/2025" },
      ]},
      { name:"Sementes / TS", products:[
        { produto:"SEMENTES FEIJÃO", dose:0, area:136.5, fase:"", obs:"MÉDIA", preco_unit:400, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"", revenda:"", vencimento:"" },
        { produto:"Dermacor", dose:0.081, area:136.5, fase:"Plantio", obs:"", preco_unit:1970, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Clorantraniliprole", revenda:"Valoriza", vencimento:"30/04/2026" },
        { produto:"Endofuse", dose:0.02, area:136.5, fase:"Plantio", obs:"", preco_unit:7550, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Flupiram", revenda:"Valoriza", vencimento:"30/09/2025" },
        { produto:"Raiz F Plus", dose:0.15, area:136.5, fase:"Plantio", obs:"", preco_unit:420, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Auxinas", revenda:"Germinar", vencimento:"30/04/2026" },
        { produto:"Aveo", dose:0.01, area:136.5, fase:"Plantio", obs:"", preco_unit:5500, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Sedaxane", revenda:"Valoriza", vencimento:"30/04/2026" },
      ]},
      { name:"Kit Sulco", products:[
        { produto:"Azos", dose:2, area:136.5, fase:"doses", obs:"2 doses", preco_unit:4.35, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Azospirillum", revenda:"Nascente", vencimento:"30/04/2026" },
        { produto:"Tropic", dose:5, area:136.5, fase:"doses", obs:"", preco_unit:4.8, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Co+Mo", revenda:"Valoriza", vencimento:"30/04/2026" },
        { produto:"Torpeno", dose:0.12, area:136.5, fase:"", obs:"", preco_unit:200, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Trichoderma", revenda:"Produttiva", vencimento:"30/04/2026" },
      ]},
      { name:"Herbicidas - Dessecação e Pós", products:[
        { produto:"Roundup wg", dose:2, area:136.5, fase:"", obs:"", preco_unit:28.96, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Glifosato", revenda:"ADM", vencimento:"30/04/2026" },
        { produto:"Basagran 600", dose:1, area:136.5, fase:"", obs:"", preco_unit:97.6, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Bentazona", revenda:"Terrena", vencimento:"30/10/2025" },
        { produto:"Dual Gold", dose:0.8, area:136.5, fase:"", obs:"Pré plantio", preco_unit:55, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"S-Metolacloro", revenda:"Nascente", vencimento:"30/04/2026" },
        { produto:"Diquat", dose:2, area:136.5, fase:"", obs:"", preco_unit:22.5, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Diquat", revenda:"Plantar", vencimento:"30/04/2026" },
        { produto:"Glufosinato (off road)", dose:2, area:136.5, fase:"", obs:"Pré plantio", preco_unit:18.6, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Glufosinato", revenda:"ADM", vencimento:"30/04/2026" },
      ]},
      { name:"Foliares", products:[
        { produto:"Nutry NiCoMo", dose:0.12, area:136.5, fase:"V4/R6", obs:"2 X 60 g", preco_unit:208, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Ni+Co+Mo", revenda:"Produttiva", vencimento:"30/04/2026" },
        { produto:"Max K 400", dose:1.5, area:136.5, fase:"", obs:"", preco_unit:17.6, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Potássio", revenda:"Produttiva", vencimento:"30/04/2026" },
        { produto:"Map Purificado (Fluid P)", dose:2.9301, area:136.5, fase:"", obs:"", preco_unit:23, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Fósforo", revenda:"Valoriza", vencimento:"30/04/2026" },
        { produto:"Promalin", dose:0.05, area:136.5, fase:"R5/R6", obs:"Pré florada", preco_unit:630, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"GA3+BAP", revenda:"Valoriza", vencimento:"30/08/2024" },
        { produto:"Kellus Copper", dose:0.134, area:136.5, fase:"V6/R5", obs:"2 X 75 G", preco_unit:94, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Cobre", revenda:"Agro Brasil", vencimento:"30/10/2025" },
      ]},
      { name:"Fungicidas", products:[
        { produto:"Nativo Plus", dose:0.7227, area:276.7, fase:"R5/R7", obs:"2 x", preco_unit:114, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Trifloxistrobina+Tebuconazol", revenda:"Agro Brasil", vencimento:"30/10/2025" },
        { produto:"Approve", dose:2, area:136.5, fase:"", obs:"", preco_unit:135, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Tiofanato-metílico", revenda:"Terrena", vencimento:"30/10/2025" },
        { produto:"Unizeb gold", dose:1.5, area:275, fase:"", obs:"", preco_unit:31.5, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Mancozebe", revenda:"Produttiva", vencimento:"30/04/2026" },
      ]},
      { name:"Inseticidas", products:[
        { produto:"Pirate", dose:0.8, area:270, fase:"Pré florada", obs:"2 x", preco_unit:85, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Clorfenapir", revenda:"Terrena", vencimento:"30/10/2025" },
        { produto:"Expedition", dose:0.3, area:136.5, fase:"", obs:"", preco_unit:162, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Bifentrina+Imidacloprido", revenda:"Valoriza", vencimento:"30/09/2025" },
        { produto:"Vivantha", dose:0.08, area:270, fase:"", obs:"2 x 75 g", preco_unit:390, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Ciantraniliprole", revenda:"ADM", vencimento:"30/04/2026" },
        { produto:"Benevia", dose:0.879, area:136.5, fase:"", obs:"", preco_unit:227, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Ciantraniliprole", revenda:"Produttiva", vencimento:"30/04/2025" },
        { produto:"Verdavis", dose:0.25, area:136.5, fase:"", obs:"", preco_unit:515, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Spirotetramat", revenda:"Nascente", vencimento:"30/04/2026" },
      ]},
      { name:"Óleos / Adjuvantes", products:[
        { produto:"TA 35 Gold", dose:0.15, area:1000, fase:"HERBICIDAS", obs:"", preco_unit:65, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Adjuvante", revenda:"Trisolo", vencimento:"30/04/2026" },
        { produto:"Krhom oil", dose:0.25, area:260, fase:"HERBICIDAS", obs:"", preco_unit:37, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Óleo Mineral", revenda:"Produttiva", vencimento:"30/04/2026" },
      ]},
    ]
  },
  Milho: {
    area: 252, ativo: true,
    op_costs: { PLANTIO:300, "APLICAÇÕES":300, FRETE:300, COLHEITA:300, "INVESTIMENTO SOLO":490 },
    categories: [
      { name:"Adubação", products:[
        { produto:"Yara Basa", dose:0.175, area:252, fase:"Plantio", obs:"Média", preco_unit:4530, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"NPK", revenda:"Yara", vencimento:"30/10/2025" },
        { produto:"Kcl", dose:0.24, area:252, fase:"Plantio", obs:"Preço médio", preco_unit:2850, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Cloreto de Potássio", revenda:"Yara", vencimento:"30/10/2025" },
        { produto:"Calcário", dose:1, area:252, fase:"Pré plantio", obs:"Diluido", preco_unit:205, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Calcário", revenda:"Calcário Noroeste", vencimento:"30/04/2025" },
        { produto:"Uréia EXCLN / Tocantins", dose:0.4, area:252, fase:"Pós plantio", obs:"Preço médio", preco_unit:3320, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Nitrogênio", revenda:"ADM / Tocantins", vencimento:"15/07/2025" },
        { produto:"Gesso", dose:0.6, area:252, fase:"Pré plantio", obs:"Diluido", preco_unit:208, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Sulfato de Cálcio", revenda:"Calcário Noroeste", vencimento:"30/04/2025" },
        { produto:"Fort C", dose:179, area:252, fase:"", obs:"Diluido", preco_unit:0.65, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Cálcio", revenda:"Valoriza", vencimento:"30/10/2025" },
      ]},
      { name:"Sementes / TS", products:[
        { produto:"SEMENTES MILHO", dose:1, area:252, fase:"", obs:"Média", preco_unit:1575, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"", revenda:"", vencimento:"30/04/2026" },
        { produto:"Endofuse", dose:0.075, area:252, fase:"", obs:"", preco_unit:7550, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Flupiram", revenda:"Valoriza", vencimento:"30/09/2025" },
        { produto:"Auras", dose:0.4, area:252, fase:"", obs:"", preco_unit:430, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Azoxistrobina", revenda:"Terrena", vencimento:"30/04/2026" },
        { produto:"Raiz F Plus", dose:0.2, area:252, fase:"", obs:"", preco_unit:420, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Auxinas", revenda:"Germinar", vencimento:"30/04/2026" },
      ]},
      { name:"Kit Sulco", products:[
        { produto:"Torpeno", dose:0.12, area:252, fase:"", obs:"", preco_unit:200, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Trichoderma", revenda:"Produttiva", vencimento:"30/04/2026" },
        { produto:"Azos", dose:2, area:252, fase:"doses", obs:"", preco_unit:4.35, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Azospirillum", revenda:"Nascente", vencimento:"30/04/2026" },
      ]},
      { name:"Herbicidas - Dessecação e Pós", products:[
        { produto:"Proof", dose:4, area:252, fase:"", obs:"Dessecação", preco_unit:22.9, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Diquat", revenda:"Nascente", vencimento:"30/04/2026" },
        { produto:"Reglone", dose:2, area:252, fase:"", obs:"", preco_unit:26.9, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Diquat", revenda:"Nascente", vencimento:"30/04/2026" },
        { produto:"Off road", dose:2, area:252, fase:"", obs:"", preco_unit:18.6, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Glufosinato", revenda:"ADM", vencimento:"30/04/2026" },
        { produto:"Terrador", dose:0.2, area:252, fase:"", obs:"", preco_unit:439, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Tiafenacil", revenda:"Nascente", vencimento:"30/04/2026" },
        { produto:"Roundup Wg", dose:2, area:252, fase:"", obs:"", preco_unit:25.5, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Glifosato", revenda:"ADM", vencimento:"30/04/2026" },
      ]},
      { name:"Foliares", products:[
        { produto:"Nutry NiCoMo", dose:0.2, area:252, fase:"", obs:"3 x 60 g", preco_unit:208, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Ni+Co+Mo", revenda:"Produttiva", vencimento:"30/04/2026" },
        { produto:"Utrisha N", dose:0.333, area:252, fase:"", obs:"", preco_unit:340, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Methylobacterium", revenda:"Valoriza", vencimento:"30/10/2025" },
        { produto:"Map Purificado (Fluid P)", dose:3.2, area:250, fase:"", obs:"", preco_unit:23, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Fósforo", revenda:"Valoriza", vencimento:"30/04/2026" },
        { produto:"Max k 400", dose:1.5, area:252, fase:"", obs:"Enchimento", preco_unit:17.6, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Potássio", revenda:"Produttiva", vencimento:"30/04/2026" },
      ]},
      { name:"Fungicidas", products:[
        { produto:"Unizeb Gold", dose:3, area:252, fase:"", obs:"", preco_unit:31.5, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Mancozebe", revenda:"Produttiva", vencimento:"30/04/2026" },
        { produto:"Excalia Max", dose:0.6, area:252, fase:"", obs:"", preco_unit:220, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Fluxapiroxade+Piraclostrobina", revenda:"Valoriza", vencimento:"30/09/2025" },
        { produto:"Belyan", dose:0.6, area:252, fase:"", obs:"", preco_unit:220, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Benzovindiflupir+Azoxistrobina", revenda:"Terrena", vencimento:"30/10/2025" },
        { produto:"Fox Xpro", dose:0.5, area:500, fase:"", obs:"2 aplicações", preco_unit:260, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Bixafen+Trifloxistrobina", revenda:"Agro Brasil", vencimento:"30/10/2025" },
      ]},
      { name:"Inseticidas", products:[
        { produto:"Pirate", dose:1.5, area:252, fase:"", obs:"", preco_unit:85, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Clorfenapir", revenda:"Terrena", vencimento:"30/10/2025" },
        { produto:"Verdavis", dose:0.25, area:500, fase:"", obs:"2 aplicações", preco_unit:515, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Spirotetramat", revenda:"Nascente", vencimento:"30/04/2026" },
        { produto:"Curbix", dose:0.8, area:252, fase:"", obs:"", preco_unit:90, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Sulfoxaflor", revenda:"Agro Brasil", vencimento:"30/09/2025" },
        { produto:"Expedition", dose:0.3, area:252, fase:"", obs:"", preco_unit:162, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Bifentrina+Imidacloprido", revenda:"Valoriza", vencimento:"30/09/2025" },
        { produto:"Exalt", dose:0.2, area:250, fase:"", obs:"", preco_unit:720, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Espinetoram", revenda:"Valoriza", vencimento:"30/09/2025" },
      ]},
      { name:"Óleos / Adjuvantes", products:[
        { produto:"TA 35 Gold", dose:0.15, area:1500, fase:"", obs:"", preco_unit:70, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Adjuvante", revenda:"Trisolo", vencimento:"30/04/2026" },
        { produto:"Óleo vegetal", dose:0.5, area:920, fase:"", obs:"", preco_unit:14.66, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Óleo Vegetal", revenda:"EM ESTOQUE", vencimento:"" },
        { produto:"Krhom oil", dose:0.25, area:500, fase:"HERBICIDAS", obs:"", preco_unit:37, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Óleo Mineral", revenda:"Produttiva", vencimento:"30/04/2026" },
      ]},
    ]
  }
};
// ─────────────────────────────────────────────────────────────────────────────
// DADOS INICIAIS — SAFRINHA / INVERNO
// ─────────────────────────────────────────────────────────────────────────────
const INITIAL_DATA_INVERNO = {
  "Milho": { area:575, ativo:true, op_costs:{ PLANTIO:300, "APLICAÇÕES":300, FRETE:300, COLHEITA:300, "INVESTIMENTO SOLO":490, IRRIGAÇÃO:0 }, categories:[
      { name:"Adubação", products:[
        { produto:"Map Mosaic", dose:0.14, area:575.0, fase:"Plantio", obs:"Média", preco_unit:4690.0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"", revenda:"Yara", vencimento:"2024-11-30" },
        { produto:"Kcl", dose:0.214, area:575.0, fase:"Plantio", obs:"Média", preco_unit:2375.0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"", revenda:"Yara", vencimento:"2024-11-30" },
        { produto:"Calcário", dose:1.0, area:575.0, fase:"Pré plantio", obs:"Diluido", preco_unit:192.5, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"", revenda:"Calcário Noroeste", vencimento:"2024-04-30" },
        { produto:"Uréia EXCLN", dose:0.14, area:575.0, fase:"Pós plantio", obs:"Média", preco_unit:3100.0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"", revenda:"ADM", vencimento:"2024-11-30" },
        { produto:"Gesso", dose:0.6, area:575.0, fase:"Pré plantio", obs:"Diluido", preco_unit:275.0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"", revenda:"Calcário Noroeste", vencimento:"2024-04-30" },
        { produto:"Ulexita", dose:10.0, area:575.0, fase:"", obs:"Diluido", preco_unit:3.6, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"", revenda:"Agro Brasil", vencimento:"2024-10-30" },
        { produto:"Yara Bela", dose:0.3, area:575.0, fase:"", obs:"Média", preco_unit:2350.0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"", revenda:"Yara", vencimento:"2024-11-30" }
      ] },
      { name:"Sementes / TS", products:[
        { produto:"SEMENTES", dose:1.0, area:575.0, fase:"", obs:"Média", preco_unit:1078.0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"", revenda:"", vencimento:"2024-09-05" }
      ] },
      { name:"Kit Sulco", products:[
        { produto:"Profix Ultra", dose:0.075, area:475.0, fase:"", obs:"", preco_unit:695.0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"", revenda:"Valoriza", vencimento:"2025-08-30" },
        { produto:"Torpeno", dose:0.15, area:475.0, fase:"", obs:"", preco_unit:216.0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"", revenda:"Produttiva", vencimento:"2025-08-30" },
        { produto:"Vigorgeo Azos", dose:0.2, area:575.0, fase:"", obs:"2 doses", preco_unit:47.0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"", revenda:"Produttiva", vencimento:"2025-08-30" },
        { produto:"Auras", dose:0.173, area:121.0, fase:"", obs:"PIVOTS", preco_unit:430.0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"", revenda:"EM ESTOQUE", vencimento:"" },
        { produto:"Raicol Resist", dose:0.173, area:100.0, fase:"", obs:"SEQUEIRO", preco_unit:230.0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"", revenda:"Produttiva", vencimento:"2025-08-30" },
        { produto:"Provilar", dose:0.3, area:100.0, fase:"", obs:"Pivot 1/11", preco_unit:240.0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"", revenda:"Produttiva", vencimento:"2025-08-30" }
      ] },
      { name:"Herbicidas - Dessecação e Pós", products:[
        { produto:"Primoleo", dose:6.0, area:575.0, fase:"", obs:"Dessecação", preco_unit:22.11, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Atrazina", revenda:"Nascente", vencimento:"2025-09-15" },
        { produto:"Mesotriona", dose:0.2, area:415.0, fase:"", obs:"", preco_unit:85.0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Mesotriona", revenda:"Pioneira", vencimento:"2025-08-30" },
        { produto:"Diquat", dose:2.0, area:575.0, fase:"", obs:"", preco_unit:23.0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Diquat", revenda:"Produttiva", vencimento:"2025-08-30" },
        { produto:"Off road", dose:2.0, area:370.0, fase:"", obs:"", preco_unit:19.44, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Glufosinato", revenda:"Nascente", vencimento:"2025-09-15" }
      ] },
      { name:"Foliares", products:[
        { produto:"Octaborato", dose:2.0, area:575.0, fase:"", obs:"Dessecação", preco_unit:16.5, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"", revenda:"Produttiva", vencimento:"2025-08-30" },
        { produto:"Bortrac", dose:1.0, area:575.0, fase:"", obs:"3 x 0,5 lt", preco_unit:36.8, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"", revenda:"Yara", vencimento:"2024-11-30" },
        { produto:"Nutry NiCoMo", dose:0.2, area:575.0, fase:"", obs:"3 x 60 g", preco_unit:210.4, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"", revenda:"Produttiva", vencimento:"2025-08-30" },
        { produto:"Produze Max", dose:1.5, area:575.0, fase:"", obs:"2 x 0,75 kg", preco_unit:19.7, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"", revenda:"Produttiva", vencimento:"2025-08-30" },
        { produto:"Magnésio Ultra", dose:6.0, area:575.0, fase:"", obs:"Repartir no ciclo", preco_unit:2.85, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"", revenda:"Terrena", vencimento:"2025-10-30" },
        { produto:"Utrisha N", dose:0.333, area:325.0, fase:"", obs:"PIVOTS", preco_unit:340.0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"", revenda:"Valoriza", vencimento:"2025-10-30" },
        { produto:"Max k 400", dose:1.5, area:323.0, fase:"", obs:"Enchimento", preco_unit:19.7, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"", revenda:"Produttiva", vencimento:"2025-09-30" },
        { produto:"Essenzamino", dose:1.0, area:323.0, fase:"", obs:"Enchimento", preco_unit:20.0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"", revenda:"Produttiva", vencimento:"2025-09-30" }
      ] },
      { name:"Fungicidas", products:[
        { produto:"Unizeb Gold", dose:3.0, area:575.0, fase:"", obs:"", preco_unit:31.5, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Mancozebe", revenda:"Produttiva", vencimento:"2025-09-30" },
        { produto:"Onsuva", dose:0.3, area:330.0, fase:"", obs:"95 ha sequeiro + 230 ha irrigado", preco_unit:350.0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Fluindapir+Difenoconazol", revenda:"Produttiva", vencimento:"2025-09-30" },
        { produto:"Odin", dose:0.2, area:575.0, fase:"", obs:"", preco_unit:45.0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Tebuconazol", revenda:"Nascente", vencimento:"2025-09-30" },
        { produto:"Fusão", dose:0.7, area:575.0, fase:"", obs:"", preco_unit:80.0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Metominostrobina+Tebuconazol", revenda:"Terrena", vencimento:"2025-10-30" },
        { produto:"Almada", dose:2.0, area:58.0, fase:"", obs:"50 ha irrigado", preco_unit:72.5, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Protioconazol+Fluxapiroxade+Mancozebe", revenda:"EM ESTOQUE", vencimento:"" },
        { produto:"Fox Xpro", dose:0.5, area:323.0, fase:"", obs:"", preco_unit:260.0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Bixafen+Trifloxistrobina", revenda:"", vencimento:"" }
      ] },
      { name:"Inseticidas", products:[
        { produto:"Clorfenapir", dose:2.0, area:575.0, fase:"", obs:"", preco_unit:65.0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Clorfenapir", revenda:"Pioneira", vencimento:"2025-08-30" },
        { produto:"Verdavis", dose:0.25, area:1000.0, fase:"", obs:"2x", preco_unit:465.0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Spirotetramat", revenda:"EM ESTOQUE", vencimento:"" },
        { produto:"Bazuka", dose:1.0, area:575.0, fase:"", obs:"", preco_unit:21.0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Metomil", revenda:"Produttiva", vencimento:"2025-08-30" },
        { produto:"Lufenurom / Kraton", dose:0.5, area:400.0, fase:"", obs:"", preco_unit:55.0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Lufenurom", revenda:"Produttiva", vencimento:"2025-09-30" },
        { produto:"Curbix", dose:0.9, area:370.0, fase:"", obs:"", preco_unit:90.0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Sulfoxaflor", revenda:"EM ESTOQUE", vencimento:"" },
        { produto:"Expedition", dose:0.3, area:370.0, fase:"", obs:"", preco_unit:162.0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Bifentrina+Imidacloprido", revenda:"Valoriza", vencimento:"2025-09-30" },
        { produto:"Clorpirifos", dose:1.25, area:575.0, fase:"", obs:"", preco_unit:31.5, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Clorpirifos", revenda:"Produttiva", vencimento:"2025-09-30" }
      ] },
      { name:"Óleos / Adjuvantes", products:[
        { produto:"TA 35 Gold", dose:0.15, area:2800.0, fase:"", obs:"Usar no lugar do óleo", preco_unit:60.0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"", revenda:"EM ESTOQUE", vencimento:"" },
        { produto:"Krhom oil", dose:1.0, area:575.0, fase:"HERBICIDAS", obs:"Usar no lugar do óleo", preco_unit:35.0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"", revenda:"EM ESTOQUE", vencimento:"" }
      ] }
    ] },
  "Feijão Irrigado": { area:160, ativo:true, op_costs:{ PLANTIO:300, "APLICAÇÕES":500, FRETE:100, COLHEITA:300, "INVESTIMENTO SOLO":490, IRRIGAÇÃO:600 }, categories:[
      { name:"Adubação", products:[] },
      { name:"Sementes / TS", products:[
        { produto:"Verimark", dose:0.3, area:160.0, fase:"", obs:"", preco_unit:0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"", revenda:"", vencimento:"" },
        { produto:"Certeza N / Plust", dose:0.2, area:160.0, fase:"", obs:"", preco_unit:0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"", revenda:"", vencimento:"" },
        { produto:"Enraize Max", dose:0.1, area:160.0, fase:"", obs:"", preco_unit:0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"", revenda:"", vencimento:"" },
        { produto:"Adage / Cruiser / ímpar", dose:0.25, area:160.0, fase:"", obs:"", preco_unit:0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"", revenda:"", vencimento:"" }
      ] },
      { name:"Kit Sulco", products:[
        { produto:"Protege / Arvatico / Provilar", dose:0.3, area:160.0, fase:"", obs:"Gastar estoque // comprar provilar", preco_unit:0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"", revenda:"", vencimento:"" },
        { produto:"Azospirilum", dose:0.2, area:160.0, fase:"", obs:"320 doses", preco_unit:0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"", revenda:"", vencimento:"" }
      ] },
      { name:"Herbicidas - Dessecação e Pós", products:[
        { produto:"Amplo", dose:1.0, area:160.0, fase:"", obs:"", preco_unit:0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Bentazona+Imazamoxi", revenda:"", vencimento:"" },
        { produto:"Select", dose:2.0, area:160.0, fase:"", obs:"", preco_unit:0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Cletodim", revenda:"", vencimento:"" },
        { produto:"Dual Gold", dose:0.75, area:160.0, fase:"", obs:"", preco_unit:0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"S-Metolacloro", revenda:"", vencimento:"" },
        { produto:"Diquat", dose:1.5, area:160.0, fase:"", obs:"", preco_unit:0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Diquat", revenda:"", vencimento:"" },
        { produto:"SHIFT 250", dose:0.3, area:160.0, fase:"", obs:"", preco_unit:0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Fomesafem", revenda:"", vencimento:"" },
        { produto:"Trifulalina", dose:1.5, area:160.0, fase:"", obs:"", preco_unit:0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Trifluralina", revenda:"", vencimento:"" },
        { produto:"Sungai Xtra", dose:0.08, area:160.0, fase:"", obs:"EM ESTOQUE", preco_unit:0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Flumioxazina", revenda:"", vencimento:"" },
        { produto:"Roundup WG", dose:2.5, area:160.0, fase:"", obs:"EM ESTOQUE", preco_unit:0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Glifosato", revenda:"", vencimento:"" },
        { produto:"Glufosinato", dose:2.5, area:160.0, fase:"", obs:"EM ESTOQUE", preco_unit:0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Glufosinato", revenda:"", vencimento:"" },
        { produto:"Diquat", dose:2.0, area:160.0, fase:"", obs:"EM ESTOQUE", preco_unit:0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Diquat", revenda:"", vencimento:"" }
      ] },
      { name:"Foliares", products:[
        { produto:"Essenza Bor", dose:1.5, area:160.0, fase:"V3 / V7 / R6", obs:"3 x 0,5 lt", preco_unit:0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"", revenda:"", vencimento:"" },
        { produto:"Maxcell", dose:0.1688, area:160.0, fase:"V2 / V6", obs:"EM ESTOQUE", preco_unit:0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"", revenda:"", vencimento:"" },
        { produto:"Promalin", dose:0.05, area:160.0, fase:"R5", obs:"EM ESTOQUE", preco_unit:0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"", revenda:"", vencimento:"" },
        { produto:"Hulk", dose:0.1, area:160.0, fase:"V3", obs:"EM ESTOQUE", preco_unit:0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"", revenda:"", vencimento:"" },
        { produto:"Nutry NiCoMo", dose:0.18, area:160.0, fase:"V2 / V6 / R7", obs:"", preco_unit:0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"", revenda:"", vencimento:"" },
        { produto:"Produze Max", dose:2.0, area:160.0, fase:"V3 / V7 / R6", obs:"3 x 0,7 kg", preco_unit:0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"", revenda:"", vencimento:"" },
        { produto:"Octaborato", dose:2.0, area:160.0, fase:"", obs:"", preco_unit:0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"", revenda:"", vencimento:"" },
        { produto:"Map Purificado", dose:5.0, area:160.0, fase:"", obs:"", preco_unit:0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"", revenda:"", vencimento:"" },
        { produto:"Forte Fluid All Forte", dose:1.0, area:160.0, fase:"R6", obs:"EM ESTOQUE", preco_unit:0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"", revenda:"", vencimento:"" },
        { produto:"Max k 400", dose:1.5, area:160.0, fase:"R7", obs:"Enchimento", preco_unit:0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"", revenda:"", vencimento:"" },
        { produto:"Magnésio Ultra", dose:6.0, area:160.0, fase:"", obs:"Repartir no ciclo", preco_unit:0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"", revenda:"", vencimento:"" },
        { produto:"Solotek Cobre", dose:0.3, area:160.0, fase:"R6", obs:"", preco_unit:0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"", revenda:"", vencimento:"" },
        { produto:"VPR PRO", dose:1.5, area:160.0, fase:"", obs:"", preco_unit:0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"", revenda:"", vencimento:"" },
        { produto:"Potencer Ultra", dose:0.25, area:160.0, fase:"", obs:"EM ESTOQUE", preco_unit:0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"", revenda:"", vencimento:"" },
        { produto:"Fulland", dose:1.0, area:160.0, fase:"", obs:"", preco_unit:0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"", revenda:"", vencimento:"" }
      ] },
      { name:"Fungicidas", products:[
        { produto:"Vessarya", dose:0.5, area:160.0, fase:"V5", obs:"", preco_unit:0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Piraclostrobina+Fluxapiroxade", revenda:"", vencimento:"" },
        { produto:"Evolution", dose:2.0, area:160.0, fase:"R5", obs:"EM ABERTO PRODUTIVA", preco_unit:0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Azoxistrobina+Protioconazol+Mancozebe", revenda:"", vencimento:"" },
        { produto:"Viovan", dose:0.5, area:160.0, fase:"R7", obs:"EM ESTOQUE", preco_unit:0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Picoxistrobina+Protioconazol", revenda:"", vencimento:"" },
        { produto:"Aproach Premium", dose:0.7, area:160.0, fase:"R8", obs:"", preco_unit:0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Ciproconazol+Picoxistrobina+Oxicloreto de Cobre", revenda:"", vencimento:"" },
        { produto:"Unizeb Gold", dose:1.5, area:160.0, fase:"", obs:"", preco_unit:0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Mancozebe", revenda:"", vencimento:"" },
        { produto:"Sialex / Parrudo", dose:2.0, area:160.0, fase:"", obs:"", preco_unit:0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Procimidona", revenda:"", vencimento:"" },
        { produto:"Fluazinam", dose:1.0, area:160.0, fase:"", obs:"", preco_unit:0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Fluazinam", revenda:"", vencimento:"" },
        { produto:"Approve", dose:1.6, area:160.0, fase:"", obs:"", preco_unit:0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Tiofanato-metílico", revenda:"", vencimento:"" }
      ] },
      { name:"Inseticidas", products:[
        { produto:"Clorfenapir Nortox", dose:1.5, area:160.0, fase:"", obs:"", preco_unit:0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Clorfenapir", revenda:"", vencimento:"" },
        { produto:"Elestal Neo", dose:0.15, area:160.0, fase:"", obs:"", preco_unit:0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Espiropidiona+Acetamiprido", revenda:"", vencimento:"" },
        { produto:"Kraton / Lufenurom 100", dose:1.0, area:160.0, fase:"", obs:"4 x", preco_unit:0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Lufenurom", revenda:"", vencimento:"" },
        { produto:"Benevia", dose:0.5, area:160.0, fase:"", obs:"", preco_unit:0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Ciantraniliprole", revenda:"", vencimento:"" },
        { produto:"Perito", dose:1.0, area:160.0, fase:"", obs:"", preco_unit:0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Acefato", revenda:"", vencimento:"" },
        { produto:"Abamectin 72", dose:1.0, area:160.0, fase:"Ácaros", obs:"", preco_unit:0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Abamectina", revenda:"", vencimento:"" },
        { produto:"Bifentrina", dose:0.6, area:160.0, fase:"", obs:"", preco_unit:0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Bifentrina", revenda:"", vencimento:"" },
        { produto:"Acetamiprid", dose:1.0, area:160.0, fase:"", obs:"", preco_unit:0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Acetamiprido", revenda:"", vencimento:"" }
      ] },
      { name:"Óleos / Adjuvantes", products:[
        { produto:"TA 35 GOLD", dose:0.15, area:1600.0, fase:"", obs:"", preco_unit:0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"", revenda:"", vencimento:"" },
        { produto:"Krhom oil", dose:0.5, area:160.0, fase:"", obs:"", preco_unit:0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"", revenda:"", vencimento:"" }
      ] }
    ] },
  "Trigo": { area:100, ativo:true, op_costs:{ PLANTIO:200, "APLICAÇÕES":350, FRETE:200, COLHEITA:350, IRRIGAÇÃO:0 }, categories:[
      { name:"Adubação", products:[
        { produto:"Fort OM 6.30.05", dose:0.26, area:100.0, fase:"Plantio", obs:"Média", preco_unit:4600.0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"", revenda:"Valoriza", vencimento:"2024-11-30" },
        { produto:"Kcl", dose:0.17, area:100.0, fase:"Plantio", obs:"Média", preco_unit:2375.0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"", revenda:"Yara", vencimento:"2024-11-30" },
        { produto:"Calcário", dose:0.7, area:100.0, fase:"Pré plantio", obs:"Diluido", preco_unit:190.0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"", revenda:"Calcário Noroeste", vencimento:"2024-04-30" },
        { produto:"Gesso", dose:0.418, area:100.0, fase:"Pré plantio", obs:"", preco_unit:250.0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"", revenda:"Calcário Noroeste", vencimento:"2024-04-30" },
        { produto:"Uréia EXCLN", dose:0.1, area:100.0, fase:"", obs:"", preco_unit:3185.0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"", revenda:"ADM", vencimento:"2024-11-30" },
        { produto:"SEMENTES", dose:190.0, area:100.0, fase:"", obs:"", preco_unit:2.0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"", revenda:"Própria", vencimento:"" },
        { produto:"Yara Bela", dose:0.27, area:100.0, fase:"Pré plantio", obs:"", preco_unit:2350.0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"", revenda:"Yara", vencimento:"2024-11-30" }
      ] },
      { name:"Sementes / TS", products:[
        { produto:"Sistiva", dose:0.15, area:100.0, fase:"Plantio", obs:"", preco_unit:345.0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"", revenda:"Terrena", vencimento:"2025-10-30" },
        { produto:"Vitavax", dose:0.3, area:100.0, fase:"Plantio", obs:"", preco_unit:62.89, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"", revenda:"Produttiva", vencimento:"2025-09-30" },
        { produto:"Standak ( Shelter )", dose:0.2, area:100.0, fase:"Plantio", obs:"", preco_unit:128.9, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"", revenda:"Produttiva", vencimento:"2025-09-30" },
        { produto:"Enraize Zn", dose:0.15, area:100.0, fase:"Plantio", obs:"", preco_unit:160.0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"", revenda:"Produttiva", vencimento:"2025-09-30" },
        { produto:"Provilar", dose:0.1579, area:100.0, fase:"", obs:"", preco_unit:240.0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"", revenda:"Produttiva", vencimento:"2025-09-30" }
      ] },
      { name:"Kit Sulco", products:[
        { produto:"Vigorgeo Azos", dose:0.2, area:100.0, fase:"", obs:"Aplicar logo após nascimento", preco_unit:4.8, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"", revenda:"Produttiva", vencimento:"2025-09-30" },
        { produto:"Torpeno", dose:0.2, area:100.0, fase:"", obs:"Aplicar logo após nascimento", preco_unit:216.0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"", revenda:"Produttiva", vencimento:"2025-09-30" }
      ] },
      { name:"Herbicidas - Dessecação e Pós", products:[
        { produto:"Dual Gold", dose:0.8, area:100.0, fase:"", obs:"Dessecação", preco_unit:54.0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"S-Metolacloro", revenda:"Nascente", vencimento:"2025-09-30" },
        { produto:"Topik", dose:0.25, area:100.0, fase:"", obs:"", preco_unit:595.0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Clodinafope-Propargil", revenda:"Nascente", vencimento:"2025-09-30" }
      ] },
      { name:"Foliares", products:[
        { produto:"Bortrac", dose:1.5, area:100.0, fase:"", obs:"", preco_unit:36.8, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"", revenda:"Yara", vencimento:"2024-11-30" },
        { produto:"Produze Max", dose:1.5, area:100.0, fase:"", obs:"", preco_unit:19.7, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"", revenda:"Produttiva", vencimento:"2025-09-30" },
        { produto:"Nutry NiCoMo", dose:0.2, area:100.0, fase:"", obs:"", preco_unit:210.4, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"", revenda:"Produttiva", vencimento:"2025-09-30" },
        { produto:"Sulfato Magnésio", dose:6.0, area:100.0, fase:"", obs:"", preco_unit:2.85, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"", revenda:"Terrena", vencimento:"2025-10-30" },
        { produto:"Potencer Ultra", dose:0.25, area:200.0, fase:"", obs:"2 X", preco_unit:91.0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"", revenda:"EM ESTOQUE", vencimento:"" },
        { produto:"Utrisha N", dose:0.333, area:100.0, fase:"", obs:"", preco_unit:340.0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"", revenda:"Valoriza", vencimento:"2025-09-30" },
        { produto:"Octaborato", dose:2.0, area:100.0, fase:"", obs:"Dessecação", preco_unit:16.5, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"", revenda:"Produttiva", vencimento:"2025-08-30" },
        { produto:"Moddus", dose:0.5, area:100.0, fase:"", obs:"", preco_unit:135.0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"", revenda:"Nascente", vencimento:"2025-09-30" },
        { produto:"Max k 400", dose:1.5, area:100.0, fase:"", obs:"", preco_unit:19.7, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"", revenda:"Produttiva", vencimento:"2025-09-30" },
        { produto:"Essenzamino", dose:1.0, area:100.0, fase:"", obs:"", preco_unit:24.0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"", revenda:"Produttiva", vencimento:"2025-09-30" }
      ] },
      { name:"Fungicidas", products:[
        { produto:"Bim Max", dose:1.0, area:200.0, fase:"", obs:"2x", preco_unit:160.0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Triciclazol+Tebuconazol", revenda:"Valoriza", vencimento:"2025-10-30" },
        { produto:"Fusão", dose:0.6, area:100.0, fase:"", obs:"", preco_unit:80.0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Metominostrobina+Tebuconazol", revenda:"Terrena", vencimento:"2025-10-30" },
        { produto:"Unizeb Gold", dose:3.0, area:100.0, fase:"", obs:"2x", preco_unit:31.5, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Mancozebe", revenda:"Produttiva", vencimento:"2025-09-30" },
        { produto:"Mesic", dose:0.5, area:100.0, fase:"", obs:"", preco_unit:120.0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Protioconazol+Picoxistrobina", revenda:"Valoriza", vencimento:"2025-10-30" },
        { produto:"Aproach Power", dose:0.6, area:100.0, fase:"", obs:"", preco_unit:82.0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Picoxistrobina+Ciproconazol", revenda:"EM ESTOQUE", vencimento:"" },
        { produto:"Tilt", dose:0.4, area:100.0, fase:"", obs:"", preco_unit:70.0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Propiconazol", revenda:"EM ESTOQUE", vencimento:"" }
      ] },
      { name:"Inseticidas", products:[
        { produto:"Pirate", dose:0.8, area:100.0, fase:"", obs:"", preco_unit:85.0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Clorfenapir", revenda:"Terrena", vencimento:"2025-10-30" },
        { produto:"Acetamiprid", dose:1.0, area:100.0, fase:"", obs:"", preco_unit:0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Acetamiprido", revenda:"", vencimento:"" },
        { produto:"Expedition", dose:0.3, area:100.0, fase:"", obs:"", preco_unit:150.0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Bifentrina+Imidacloprido", revenda:"EM ESTOQUE", vencimento:"" },
        { produto:"Lufenurom 100", dose:0.5, area:100.0, fase:"", obs:"", preco_unit:55.0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Lufenurom", revenda:"Produttiva", vencimento:"2025-09-30" },
        { produto:"Perito", dose:1.0, area:100.0, fase:"", obs:"", preco_unit:0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"Acefato", revenda:"", vencimento:"" }
      ] },
      { name:"Óleos / Adjuvantes", products:[
        { produto:"TA 35 Gold", dose:0.15, area:600.0, fase:"HERBICIDAS", obs:"Usar no lugar do óleo", preco_unit:60.0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"", revenda:"EM ESTOQUE", vencimento:"" },
        { produto:"Krhom oil", dose:1.0, area:100.0, fase:"HERBICIDAS", obs:"Usar no lugar do óleo", preco_unit:35.0, preco_compra:null, fornecedor_compra:null, ingrediente_ativo:"", revenda:"EM ESTOQUE", vencimento:"" }
      ] }
    ] },
  "Milho Irrigado": { area:0, ativo:false, op_costs:{ PLANTIO:300, "APLICAÇÕES":300, FRETE:300, COLHEITA:300, "INVESTIMENTO SOLO":490, IRRIGAÇÃO:600 }, categories:[] },
  "Milho Semente": { area:0, ativo:false, op_costs:{ PLANTIO:300, "APLICAÇÕES":300, FRETE:300, COLHEITA:300, "INVESTIMENTO SOLO":490 }, categories:[] },
  "Milho Sequeiro": { area:0, ativo:false, op_costs:{ PLANTIO:300, "APLICAÇÕES":300, FRETE:300, COLHEITA:300, "INVESTIMENTO SOLO":490 }, categories:[] },
  "Sorgo": { area:0, ativo:false, op_costs:{ PLANTIO:300, "APLICAÇÕES":300, FRETE:300, COLHEITA:300 }, categories:[] },
};

// ─────────────────────────────────────────────────────────────────────────────
// PLANEJAMENTO DE CAMPO — dados por lote/talhão (recuperados de um commit anterior
// que havia sido sobrescrito por engano por um "restore" de backup mais antigo)
// ─────────────────────────────────────────────────────────────────────────────
const PLAN_VERAO_INICIAL = [
  {id:"pv1",lote:"LOTE 11 PIVOT 01",area:100,cultura:"Soja",variedade:"NEO 761 I2X",adubacao:"Yara Basa 128 kg",kcl:"241 kg",ciclo:117,populacao:12,dataPlantio:"16/10/2025",previsaoColheita:"10/02/2026",obs:""},
  {id:"pv2",lote:"LOTE 11 PIVOT 02",area:80.5,cultura:"Soja",variedade:"OLIMPO IPRO / DM 78IX80 I2X",adubacao:"Yara Basa 44 kg",kcl:"250 kg",ciclo:123,populacao:10.5,dataPlantio:"11/10/2025",previsaoColheita:"11/02/2026",obs:""},
  {id:"pv3",lote:"LOTE 11 PIVOT 03",area:41,cultura:"Soja",variedade:"RAPTOR I2X / NEO 700 I2X",adubacao:"Yara Basa 164 kg",kcl:"223 kg",ciclo:107,populacao:12,dataPlantio:"14/10/2025",previsaoColheita:"29/01/2026",obs:""},
  {id:"pv4",lote:"LOTE 11 PIVOT 04",area:13.5,cultura:"Milho",variedade:"AS 1868 PRO 4",adubacao:"Yara Basa 124 kg",kcl:"250 kg",ciclo:135,populacao:3.5,dataPlantio:"06/11/2025",previsaoColheita:"21/03/2026",obs:""},
  {id:"pv5",lote:"LOTE 11 SEQUEIRO BICOS",area:54,cultura:"Milho",variedade:"FS 695 PWU / DKB 358 PRO 4 / AS 1868",adubacao:"Yara Basa 122 kg",kcl:"217 kg",ciclo:135,populacao:3.5,dataPlantio:"06/11/2025",previsaoColheita:"21/03/2026",obs:""},
  {id:"pv6",lote:"LOTE 11 BICOS DIVISA",area:36,cultura:"Soja",variedade:"NS 7524 IPRO",adubacao:"Yara Basa 122 kg",kcl:"217 kg",ciclo:117,populacao:12.5,dataPlantio:"06/11/2025",previsaoColheita:"03/03/2026",obs:""},
  {id:"pv7",lote:"LOTE 11 SEQUEIRO MUTHEMA",area:38,cultura:"Soja",variedade:"NS 7524 IPRO",adubacao:"Yara Basa 122 kg",kcl:"217 kg",ciclo:117,populacao:12.5,dataPlantio:"05/11/2025",previsaoColheita:"02/03/2026",obs:""},
  {id:"pv8",lote:"LOTE 13 PIVOT 01",area:101.5,cultura:"Soja",variedade:"TORMENTA CE / MITICA CE",adubacao:"Yara Basa 14 kg",kcl:"226 kg",ciclo:115,populacao:12.5,dataPlantio:"14/10/2025",previsaoColheita:"06/02/2026",obs:""},
  {id:"pv9",lote:"LOTE 13 PIVOT 02",area:57.5,cultura:"Soja",variedade:"OLIMPO IPRO",adubacao:"Yara Basa 129 kg",kcl:"220 kg",ciclo:123,populacao:10.5,dataPlantio:"10/10/2025",previsaoColheita:"10/02/2026",obs:""},
  {id:"pv10",lote:"LOTE 13 PIVOT 03",area:26.5,cultura:"Milho",variedade:"FS 695 PWU RR / DKB 358 PRO 4",adubacao:"Yara Basa 179 kg",kcl:"217 kg",ciclo:135,populacao:3.5,dataPlantio:"05/11/2025",previsaoColheita:"20/03/2026",obs:""},
  {id:"pv11",lote:"LOTE 13 SEQUEIRO",area:119.5,cultura:"Soja",variedade:"TORMENTA CE",adubacao:"Yara Basa 66 kg",kcl:"221 kg",ciclo:115,populacao:12.5,dataPlantio:"05/11/2025",previsaoColheita:"28/02/2026",obs:""},
  {id:"pv12",lote:"LOTE 38",area:132,cultura:"Soja",variedade:"NS 7676 IPRO",adubacao:"Fort OM 140 kg",kcl:"156 kg",ciclo:120,populacao:10,dataPlantio:"19/11/2025",previsaoColheita:"19/03/2026",obs:""},
  {id:"pv13",lote:"LOTE 39",area:251.4,cultura:"Soja",variedade:"TORMENTA CE / B 5830 CE / NEO 761",adubacao:"Yara Basa 135 kg",kcl:"189 kg",ciclo:118,populacao:12,dataPlantio:"20/11/2025",previsaoColheita:"18/03/2026",obs:""},
  {id:"pv14",lote:"LOTE 40",area:158,cultura:"Milho",variedade:"P 40537 PWU RR",adubacao:"Yara Basa 194 kg",kcl:"248 kg",ciclo:135,populacao:3.5,dataPlantio:"10/11/2025",previsaoColheita:"25/03/2026",obs:""},
  {id:"pv15",lote:"LOTE 40 CHAPADÃO",area:136.5,cultura:"Feijão",variedade:"RAJADO FS 311",adubacao:"Fort OM 250 / Yara Basa 80 kg",kcl:"212 kg",ciclo:80,populacao:12,dataPlantio:"08/11/2025",previsaoColheita:"27/01/2026",obs:""},
];
const PLAN_SAFRINHA_INICIAL = [
  {id:"ps1",lote:"LOTE 11 PIVOT 01",area:100,cultura:"Feijão Irrigado",variedade:"DAMA",adubacaoPlantio:"MAP 176 kg",cobertura:"KCl 139 kg",nCobertura:"Ureia 250 kg",populacao:0,dataPlantio:"",previsaoColheita:"",obs:""},
  {id:"ps2",lote:"LOTE 11 PIVOT 02",area:80.5,cultura:"Milho",variedade:"P3808 VYHR",adubacaoPlantio:"MAP 73 kg",cobertura:"KCl 250 kg",nCobertura:"Ureia 400 kg",populacao:3.4,dataPlantio:"",previsaoColheita:"",obs:"TSI Completo"},
  {id:"ps3",lote:"LOTE 11 PIVOT 03",area:41,cultura:"Milho",variedade:"FS 695 PWURR",adubacaoPlantio:"MAP 211 kg",cobertura:"KCl 217 kg",nCobertura:"Ureia 400 kg",populacao:3.4,dataPlantio:"",previsaoColheita:"",obs:""},
  {id:"ps4",lote:"LOTE 11 PIVOT 04",area:14,cultura:"Feijão Irrigado",variedade:"DAMA",adubacaoPlantio:"MAP 150 kg",cobertura:"KCl 176 kg",nCobertura:"Ureia 250 kg",populacao:0,dataPlantio:"",previsaoColheita:"",obs:""},
  {id:"ps5",lote:"LOTE 13 PIVOT 01",area:101.5,cultura:"Trigo",variedade:"BRS 264",adubacaoPlantio:"MAP 100 kg",cobertura:"KCl 100 kg",nCobertura:"Ureia 300 kg",populacao:0,dataPlantio:"",previsaoColheita:"",obs:""},
  {id:"ps6",lote:"LOTE 13 PIVOT 02",area:57.5,cultura:"Milho",variedade:"P40537 PWURR",adubacaoPlantio:"MAP 180 kg",cobertura:"KCl 250 kg",nCobertura:"Ureia 400 kg",populacao:3.4,dataPlantio:"",previsaoColheita:"",obs:""},
  {id:"ps7",lote:"LOTE 13 PIVOT 03",area:26.5,cultura:"Feijão Irrigado",variedade:"DAMA",adubacaoPlantio:"MAP 210 kg",cobertura:"KCl 131 kg",nCobertura:"Ureia 250 kg",populacao:0,dataPlantio:"",previsaoColheita:"",obs:""},
  {id:"ps8",lote:"LOTE 40 CHAPADÃO",area:136.5,cultura:"Sorgo",variedade:"K 200",adubacaoPlantio:"MAP 58 kg",cobertura:"KCl 171 kg",nCobertura:"Ureia 200 kg",populacao:12.5,dataPlantio:"",previsaoColheita:"",obs:"Beneficiado"},
  {id:"ps9",lote:"LOTE 13 SEQUEIRO",area:119.5,cultura:"Sorgo",variedade:"1G100 / AA 227",adubacaoPlantio:"MAP 48 kg",cobertura:"KCl 141 kg",nCobertura:"Ureia 150 kg",populacao:12,dataPlantio:"",previsaoColheita:"",obs:""},
  {id:"ps10",lote:"LOTE 11 MUTHEMA + BICO DIVISA",area:75,cultura:"Sorgo",variedade:"1G100",adubacaoPlantio:"MAP 52 kg",cobertura:"KCl 150 kg",nCobertura:"Ureia 150 kg",populacao:12.5,dataPlantio:"",previsaoColheita:"",obs:""},
];

// ── TS / Kit Sulco alimentado a partir da Programação ──
// Formata "produto dose unidade" pra linha de texto (ex: "Dermacor 0,166 L (166 ml)", "Azos 2 kg"),
// com espaço entre número e unidade, valor exato (sem arredondar) e conversão pra ml quando a
// unidade é litro.
const UNID_TEXTO_TS = { kg:"kg", Lt:"L", Tn:"t", bag:"bag", sc:"sc" };
// toFixed(6) só neutraliza erro de ponto flutuante do JS (ex.: 0.1+0.2), não arredonda a dose real —
// doses digitadas não chegam nem perto de 6 casas decimais. Zeros à direita são cortados depois.
function fmtDoseTexto(n) {
  let s = Number(n||0).toFixed(6);
  if (s.includes(".")) s = s.replace(/0+$/,"").replace(/\.$/,"");
  return s.replace(".", ",");
}
function formatarLinhaProdutoTS(p) {
  const unidRaw = p.unidade || "";
  const unid = UNID_TEXTO_TS[unidRaw] ?? unidRaw;
  let linha = `${p.produto} ${fmtDoseTexto(p.dose)}${unid?" "+unid:""}`.trim();
  if (unidRaw === "Lt") linha += ` (${fmtDoseTexto((Number(p.dose)||0)*1000)} ml)`;
  return linha;
}
// Extrai a variedade de uma Observação no formato "Cultura Variedade" (ex.: "Soja TMG 7062" pra
// cultura "Soja" vira "TMG 7062") — casa palavra por palavra ignorando acento/maiúscula. Observação
// que não começa com o nome da cultura (anotação livre antiga, tipo "2 doses" ou "850 hectares") é
// desconsiderada pro agrupamento: retorna null e o produto entra como comum a todas as variedades.
// Tira o lembrete que vem depois do nome da variedade: "Neo 700 I2X branca - em estoque" é a
// MESMA variedade que "Neo 700 I2X branca" — o "em estoque" fala dos produtos daquela linha, não
// de outra variedade. Sem cortar, os dois textos viravam dois grupos com o tratamento repetido.
// Corta no hífen/travessão cercado de espaço e na vírgula/ponto e vírgula. NÃO corta na barra:
// tem variedade cujo nome tem barra no meio ("K200 / 1G100").
function semAnotacaoVariedade(nome) {
  const t = String(nome||"").split(/\s+[-–—]\s+|[,;]/)[0].trim();
  return t || String(nome||"").trim();
}
function extrairVariedadeObs(raw, cultura) {
  const palavras = (raw||"").trim().split(/\s+/).filter(Boolean);
  if (!palavras.length) return null;
  const cultPalavras = normalizarNome(cultura).split(" ").filter(Boolean);
  for (let i=0;i<cultPalavras.length;i++) {
    if (normalizarNome(palavras[i]||"") !== cultPalavras[i]) return null;
  }
  return semAnotacaoVariedade(palavras.slice(cultPalavras.length).join(" "));
}
// Observação no formato "exceto A, B" (ou "menos A, B"): o produto vale pra todas as variedades
// MENOS as listadas. É assim que se marca um produto que quase todas recebem mas algumas
// dispensam — o enraizador, por exemplo, que não vai nas variedades compradas já tratadas.
// As variedades citadas aqui também passam a existir na tela de TS, mesmo sem nenhum produto
// específico delas: sem isso não haveria como mostrar uma variedade que só recebe o que é comum.
// Separadores aceitos: vírgula, barra e ponto e vírgula ("exceto Tormenta / Neo 700 I2X tratada").
// " e " NÃO separa, de propósito: nome de variedade é escrito livre e pode ter " e " no meio.
// Partir por " e " transformaria um nome só em dois nomes inexistentes, e aí a exceção não pegaria
// variedade nenhuma — errar pra menos (deixar junto) é recuperável, errar pra mais não é.
function extrairExcecoesObs(raw) {
  const t = (raw||"").trim();
  const primeira = normalizarNome(t.split(/\s+/)[0]||"");
  if (primeira !== "exceto" && primeira !== "menos") return null;
  // "exceto A e B" separa igual a "exceto A / B"
  const nomes = t.replace(/^\S+\s*/, "").split(/\s*[,;\/]\s*|\s+e\s+/i).map(semAnotacaoVariedade).filter(Boolean);
  return nomes.length ? nomes : null;
}
// "todas as variedades", "todos os híbridos" e afins: o produto vale pra todas, igual à observação
// em branco. Precisa ser reconhecido explicitamente, senão viraria uma variedade chamada "todas as
// variedades".
// A frase vale em QUALQUER ponto do texto, não só no começo: na prática ela vem acompanhada de um
// lembrete de dose ("todas as variedades, 2 doses de Azos", "10 doses de inoculante em todas as
// variedades"). A frase manda; o resto da observação é anotação e não separa variedade nenhuma.
// Precisa do substantivo junto (variedades/híbridos/cultivares/materiais) pra "todas as bags" ou
// "todos os pivôs" não serem confundidos com isso — esses dois continuam valendo pelo começo, que
// é como sempre se escreveu.
const RE_OBS_TODAS = /\btod[oa]s\b(?:\s+\b(?:as|os)\b)?\s+\b(?:variedades?|hibridos?|cultivares?|materiais|material)\b/;
function obsDizTodas(raw) {
  const t = (raw||"").trim();
  if (!t) return false;
  if (RE_OBS_TODAS.test(normalizarNome(t))) return true;
  const primeira = normalizarNome(t.split(/\s+/)[0]||"");
  return primeira === "todas" || primeira === "todos";
}
// "só Neo 700 I2X branca", "somente ...", "apenas ...": jeito explícito de dizer que o produto vai
// numa variedade só. Existe porque a Observação é campo de anotação livre — ali também se escreve
// o que o produto faz ("Solubilizador de P", "Nematicida") e quanto pega ("225 hectares") — e ler
// toda anotação como nome de variedade enchia a tela de variedades que não existem, tirando o
// produto das variedades de verdade. Com "só" na frente não há dúvida.
function extrairSomenteObs(raw) {
  const t = (raw||"").trim();
  const primeira = normalizarNome(t.split(/\s+/)[0]||"");
  if (primeira !== "so" && primeira !== "somente" && primeira !== "apenas") return null;
  // "exceto A e B" separa igual a "exceto A / B"
  const nomes = t.replace(/^\S+\s*/, "").split(/\s*[,;\/]\s*|\s+e\s+/i).map(semAnotacaoVariedade).filter(Boolean);
  return nomes.length ? nomes : null;
}
// Bate um texto solto contra as variedades conhecidas: vale como variedade quando a PRIMEIRA
// PALAVRA é a mesma. É o que reconhece "Neo 700 I2X branca" ao lado de "Neo 700 I2X tratada", e
// "P40537 PWURR branco" ao lado de "P40537 tratado" — o sufixo distingue o lote tratado do não
// tratado e muda de linha pra linha, mas o nome do material é o mesmo e vem na frente.
// Comparação por palavra inteira, nunca por letra, pra "P4" não bater com "P40537". Anotação de
// finalidade ("Solubilizador de P", "Nematicida") e de área ("225 hectares") não têm primeira
// palavra em comum com variedade nenhuma, e é assim que param de virar variedade.
function pareceVariedade(texto, conhecidas) {
  const primeira = normalizarNome(texto).split(" ").filter(Boolean)[0];
  if (!primeira) return false;
  for (const k of conhecidas) {
    if (String(k).split(" ").filter(Boolean)[0] === primeira) return true;
  }
  return false;
}
// Variedades que realmente existem naquela cultura, tiradas do Planejamento de Campo (a coluna
// Variedade de cada lote). É a lista que decide se uma anotação solta na Observação é nome de
// variedade ou só um lembrete: "Neo 700 I2X branca" está plantada, "Solubilizador de P" não.
function variedadesDoPlano(plano, cultura) {
  const alvo = normalizarNome(cultura);
  const set = new Map();
  (plano||[]).forEach(r => {
    if (normalizarNome(r.cultura||"") !== alvo) return;
    const v = (r.variedade||"").trim();
    if (v) set.set(normalizarNome(v), v);
  });
  return set;
}
// Agrupa os produtos de TS e Kit Sulco de cada cultura por variedade, a partir da Observação de
// cada produto na Programação. A Observação é campo livre, então só vira variedade o que dá pra
// afirmar que é variedade:
//   - "todas as variedades"            -> todas (igual a deixar em branco)
//   - "exceto A / B"                   -> todas menos A e B
//   - "só A" / "somente A" / "apenas A"-> só A
//   - "Soja Neo 700 I2X branca"        -> só ela (nome da cultura na frente)
//   - nome que está plantado no Planejamento de Campo daquela cultura -> só ele
//   - QUALQUER OUTRA COISA             -> anotação livre, o produto vale pra todas
// A última linha é o que faz "Solubilizador de P", "Nematicida" e "225 hectares" pararem de virar
// variedade — e, com elas, o produto parar de sumir das variedades de verdade.
// Uma variedade = um grupo de texto (comuns + específicos), casando por nome normalizado pra não
// duplicar por acento/maiúscula digitados diferente em dois produtos. Sem nenhuma variedade
// reconhecida na cultura inteira, gera um grupo só, sem variedade.
function computarGruposTS(dProg, plano) {
  const grupos = [];
  Object.entries(dProg||{}).forEach(([cultura, c]) => {
    const prodsTS = ((c.categories||[]).find(cat=>cat.name==="TS")||{}).products || [];
    const prodsKS = ((c.categories||[]).find(cat=>cat.name==="Kit Sulco")||{}).products || [];
    if (!prodsTS.length && !prodsKS.length) return;
    const todos = [...prodsTS, ...prodsKS];
    // Variedades conhecidas dessa cultura: as plantadas, pelo Planejamento de Campo, mais as que a
    // própria Programação declara de forma explícita ("exceto X", "só X", "Soja X"). É contra esta
    // lista que uma anotação solta é conferida antes de virar variedade — é o que separa
    // "Neo 700 I2X branca" de "Solubilizador de P".
    const plantadas = variedadesDoPlano(plano, cultura);
    const conhecidas = new Set(plantadas.keys());
    todos.forEach(p => {
      const ex = extrairExcecoesObs(p.obs);  if (ex) ex.forEach(n => conhecidas.add(normalizarNome(n)));
      const so = extrairSomenteObs(p.obs);   if (so) so.forEach(n => conhecidas.add(normalizarNome(n)));
      const pre = extrairVariedadeObs(p.obs, cultura); if (pre) conhecidas.add(normalizarNome(pre));
    });
    // No KIT SULCO a observação é anotação livre ("10 doses", "aplicar no sulco"), não nome de
    // variedade: sem observação — e com observação solta também — o produto vale pra TODAS as
    // variedades. Ler a anotação como variedade criava uma variedade falsa ("10 doses") e, pior,
    // tirava o produto de todas as variedades de verdade, que é como o Nodugran sumia da lavoura
    // inteira. Lá só as formas explícitas valem: "todas ...", "exceto ...", "só ..." e o nome com
    // a cultura na frente. No TS, além dessas, a anotação solta também vira variedade — mas só
    // quando casa com uma variedade conhecida da cultura.
    const variedadeDoProduto = (p, ehKitSulco) => {
      if (extrairExcecoesObs(p.obs) || obsDizTodas(p.obs)) return null;
      const somente = extrairSomenteObs(p.obs);
      if (somente) return somente;                       // "só A" (ou "só A / B")
      const comPrefixo = extrairVariedadeObs(p.obs, cultura);
      if (comPrefixo) return [comPrefixo];               // "Soja Neo 700 I2X branca"
      if (ehKitSulco) return null;
      // Anotação solta no TS só é variedade se casar com uma variedade conhecida — e entra sem o
      // lembrete que vier depois ("Neo 700 I2X branca - em estoque" -> "Neo 700 I2X branca").
      const solta = semAnotacaoVariedade(p.obs);
      return solta && pareceVariedade(solta, conhecidas) ? [solta] : null;
    };
    const obsMap = new Map();
    // Variedade citada de forma explícita na observação ("exceto X", "só X") sempre vira linha,
    // mesmo que não esteja no Plano de Campo: a observação é quem manda. Filtrar pelo Plano
    // derrubava linhas de verdade, como "Campo semente", e exceções escritas com nome diferente
    // do Plano ("Neo 700" x "NEO 700 I2X").
    const registrar = v => { const k = normalizarNome(v); if (k && !obsMap.has(k)) obsMap.set(k, v); };
    [[prodsTS,false],[prodsKS,true]].forEach(([lista, ehKitSulco]) => lista.forEach(p => {
      const v = variedadeDoProduto(p, ehKitSulco);
      if (v) v.forEach(registrar);
      const excecoes = extrairExcecoesObs(p.obs);
      if (excecoes) excecoes.forEach(registrar);
    }));
    // Havendo variedade nomeada, entra também o grupo das que não foram citadas — "Demais
    // variedades" — com o que vale pra todo mundo. Sem ele o tratamento padrão da lavoura não
    // apareceria em lugar nenhum assim que uma variedade ganhasse tratamento próprio.
    // O nome da linha das demais é o das variedades plantadas no Plano de Campo que não ganharam
    // linha própria ("NS 89 VIP 3 e FS 695 PWURR"). Muitas (mais de 4) ou nenhuma: "Demais variedades".
    const nomeadas = [...obsMap.keys()];
    // Compara sem espaço e aceitando um nome como começo do outro: o Plano escreve "P 39209 PWU"
    // e a observação "P39209PW" — é a mesma variedade.
    const compacto = t => String(t).replace(/[^a-z0-9]/g, "");
    const cobertaPor = (k, n) => { const a = compacto(k), b = compacto(n);
      return !!a && !!b && Math.min(a.length, b.length) >= 4 && (a.startsWith(b) || b.startsWith(a)); };
    const restantes = [...plantadas.entries()].filter(([k]) => !nomeadas.some(n => cobertaPor(k, n))).map(([,v]) => v);
    const nomeDemais = restantes.length && restantes.length <= 4 ? juntarNomesPt(restantes) : "Demais variedades";
    const entradas = obsMap.size ? [...obsMap.entries(), ["", nomeDemais]] : [["", ""]];
    const daCultura = entradas.map(([key, display]) => {
      const pertence = ehKitSulco => p => {
        const excecoes = extrairExcecoesObs(p.obs);
        if (excecoes) return !excecoes.some(n => normalizarNome(n) === key);
        const v = variedadeDoProduto(p, ehKitSulco);
        return !v || v.some(n => normalizarNome(n)===key);
      };
      return { key, display,
        dose100kg: prodsTS.filter(pertence(false)).map(formatarLinhaProdutoTS).join("\n"),
        kitSulco: prodsKS.filter(pertence(true)).map(formatarLinhaProdutoTS).join("\n") };
    });
    // Variedades que recebem exatamente o mesmo tratamento viram uma linha só ("Tormenta e Neo
    // 700 tratada"), em vez de linhas repetidas com o conteúdo idêntico. O grupo das demais fica
    // sempre por último e sozinho, porque representa o padrão e não uma variedade específica.
    const porTratamento = new Map();
    daCultura.filter(g => g.key).forEach(g => {
      const k = g.dose100kg+"␟"+g.kitSulco;
      if (porTratamento.has(k)) porTratamento.get(k).push(g);
      else porTratamento.set(k, [g]);
    });
    porTratamento.forEach(iguais => {
      const base = iguais[0];
      grupos.push({
        origemKey: cultura+"||"+iguais.map(g=>g.key).sort().join("+"),
        cultura,
        variedadeDefault: juntarNomesPt(iguais.map(g=>g.display)),
        dose100kg: base.dose100kg,
        kitSulco: base.kitSulco,
      });
    });
    // Só entra se tiver algum produto: quando todo produto é específico de alguma variedade, não
    // sobra tratamento padrão nenhum e uma linha "Demais variedades" vazia só polui a tela.
    const demais = daCultura.find(g => !g.key);
    if (demais && (demais.dose100kg || demais.kitSulco)) {
      grupos.push({ origemKey: cultura+"||", cultura, variedadeDefault: demais.display,
        dose100kg: demais.dose100kg, kitSulco: demais.kitSulco });
    }
  });
  return grupos;
}
// ["Tormenta","Neo 700 tratada"] -> "Tormenta e Neo 700 tratada"; com três ou mais, "A, B e C".
function juntarNomesPt(nomes) {
  if (nomes.length <= 1) return nomes[0] || "";
  return nomes.slice(0,-1).join(", ") + " e " + nomes[nomes.length-1];
}
// Produtos de TS/Kit Sulco comuns a qualquer variedade daquela cultura (sem Observação
// reconhecida como variedade) — usado como ponto de partida ao adicionar manualmente uma nova
// variedade na tela de TS/Kit Sulco, em vez de um texto fixo de exemplo sem relação com o que
// foi realmente lançado na Programação.
function produtosComunsTS(dProg, cultura) {
  const c = (dProg||{})[cultura];
  if (!c) return { dose100kg:"", kitSulco:"" };
  const prodsTS = ((c.categories||[]).find(cat=>cat.name==="TS")||{}).products || [];
  const prodsKS = ((c.categories||[]).find(cat=>cat.name==="Kit Sulco")||{}).products || [];
  const comum = p => !extrairVariedadeObs(p.obs, cultura) && !extrairSomenteObs(p.obs);
  return {
    dose100kg: prodsTS.filter(comum).map(formatarLinhaProdutoTS).join("\n"),
    kitSulco: prodsKS.filter(comum).map(formatarLinhaProdutoTS).join("\n"),
  };
}
// Mescla os grupos calculados da Programação na lista de TS/Kit Sulco: atualiza dose100kg/kitSulco
// dos registros já ligados a um grupo (achados pelo origemKey, não pelo nome da variedade — assim
// continua reconhecendo mesmo se o usuário renomear a variedade depois), cria registro novo pra
// grupo sem correspondência, e NUNCA mexe em registro sem origemKey (criado manualmente) nem na
// observação.
// O nome da variedade acompanha a Programação ENQUANTO o usuário não tiver renomeado a linha:
// variedadeAuto guarda o nome que o app pôs da última vez, e a comparação com ele diz quem manda.
// Sem isso o nome ficava travado no primeiro que apareceu — linha com o conteúdo certo de hoje e o
// nome de meses atrás, ou em branco, que foi o que deixou a tela confusa. Linha antiga sem
// variedadeAuto só tem o nome preenchido quando está vazio: aí não há o que respeitar.
function mesclarGruposTS(atual, grupos) {
  let changed = false;
  const existentes = new Set(atual.filter(r=>r.origemKey).map(r=>r.origemKey));
  // Mesma regra pros três campos que vêm prontos: o app manda enquanto o usuário não tiver mexido.
  // O espelho (<campo>Auto) guarda o que o app escreveu da última vez; se o valor atual ainda é
  // igual a ele, ninguém mexeu e o campo segue acompanhando a Programação. Campo sem espelho é
  // linha antiga — até agora esses dois eram somente-leitura, então não tem edição a preservar.
  const campoDoApp = (r, campo, vazioContaComoLivre) =>
    r[campo+"Auto"] !== undefined ? r[campo] === r[campo+"Auto"]
                                  : (vazioContaComoLivre ? !(r[campo]||"").trim() : true);
  const atualizado = atual.map(r => {
    if (!r.origemKey) return r;
    const g = grupos.find(x=>x.origemKey===r.origemKey);
    if (!g) return r;
    const variedade  = campoDoApp(r,"variedade",true) ? g.variedadeDefault : r.variedade;
    const dose100kg  = campoDoApp(r,"dose100kg")      ? g.dose100kg        : r.dose100kg;
    const kitSulco   = campoDoApp(r,"kitSulco")       ? g.kitSulco         : r.kitSulco;
    if (r.cultura===g.cultura && r.variedade===variedade && r.dose100kg===dose100kg
        && r.kitSulco===kitSulco && r.variedadeAuto===g.variedadeDefault
        && r.dose100kgAuto===g.dose100kg && r.kitSulcoAuto===g.kitSulco) return r;
    changed = true;
    return { ...r, cultura:g.cultura, variedade, dose100kg, kitSulco,
             variedadeAuto:g.variedadeDefault, dose100kgAuto:g.dose100kg, kitSulcoAuto:g.kitSulco };
  });
  const novos = grupos.filter(g=>!existentes.has(g.origemKey)).map(g => {
    changed = true;
    return { id:newId(), origemKey:g.origemKey, cultura:g.cultura, variedade:g.variedadeDefault,
             variedadeAuto:g.variedadeDefault, dose100kg:g.dose100kg, dose100kgAuto:g.dose100kg,
             kitSulco:g.kitSulco, kitSulcoAuto:g.kitSulco, obs:"" };
  });
  return changed ? [...atualizado, ...novos] : atual;
}
// Campo de uma linha automática que o usuário editou à mão: parou de acompanhar a Programação.
function campoEditadoAMao(row, campo) {
  return !!row.origemKey && row[campo+"Auto"] !== undefined && row[campo] !== row[campo+"Auto"];
}
// Apaga as linhas que vieram da Programação e refaz todas a partir dela. É o que limpa as
// automáticas órfãs — as que nasceram de uma regra de leitura da observação que não vale mais
// ("850 hectares" virando variedade, por exemplo): elas não correspondem a nenhum grupo atual,
// então somem na limpeza e não voltam. Linha criada à mão não tem origemKey e não é tocada.
// A observação digitada na linha (ex: "semente veio sem tratamento") não vem da Programação,
// então é mantida na linha refeita do mesmo grupo. apagarManuais tira também as linhas sem 🔗.
function refazerGruposTS(atual, grupos, apagarManuais) {
  const obsPorOrigem = new Map(atual.filter(r => r.origemKey && (r.obs||"").trim()).map(r => [r.origemKey, r.obs]));
  const refeito = mesclarGruposTS(atual.filter(r => !r.origemKey && !apagarManuais), grupos);
  return refeito.map(r => r.origemKey && !r.obs && obsPorOrigem.has(r.origemKey) ? { ...r, obs: obsPorOrigem.get(r.origemKey) } : r);
}

const TS_VERAO_INICIAL = [
  {id:"ts1",cultura:"Soja",variedade:"B 5830 CE",dose100kg:"Dermacor\nLumitreo\nEndofuse\nAuras\nRaiz F Plus",kitSulco:"Azos 2 doses\nNodugran 10 doses\nTorpeno 0,12 L/ha",obs:"SEM AVEO"},
  {id:"ts2",cultura:"Soja",variedade:"Demais variedades",dose100kg:"Dermacor\nLumitreo\nEndofuse\nAuras\nRaiz F Plus\nAveo",kitSulco:"Azos 2 doses\nNodugran 10 doses\nTorpeno 0,12 L/ha",obs:""},
  {id:"ts3",cultura:"Milho",variedade:"Todas",dose100kg:"Endofuse\nAuras\nRaiz F Plus",kitSulco:"Azos 2 doses\nTorpeno 0,12 L/ha",obs:""},
  {id:"ts4",cultura:"Feijão",variedade:"Todas",dose100kg:"Dermacor\nCerteza/Torino\nImpar/Adage\nEndofuse\nRaiz F Plus\nAveo",kitSulco:"Azos 2 doses\nTropic 5 doses\nTorpeno 0,12 L/ha",obs:""},
];
const TS_SAFRINHA_INICIAL = [
  {id:"tsi1",cultura:"Milho",variedade:"P40537 PWURR",dose100kg:"Nema Protection 75ml\nTrich Protection 300ml\nBioma Azum 200ml\nBioma Phos 150ml",kitSulco:"",obs:"TSI Completo"},
  {id:"tsi2",cultura:"Feijão",variedade:"DAMA",dose100kg:"Dermacor 80ml\nAdage/Impar 300ml\nEndofuse 15ml\nCerteza 200ml\nAcrescent Raiz 200ml",kitSulco:"Vigorgeo Azos 200ml",obs:""},
  {id:"tsi3",cultura:"Trigo",variedade:"BRS 264",dose100kg:"Enraize ZN 100ml\nVitavax 300ml\nStandak 150ml",kitSulco:"",obs:""},
  {id:"tsi4",cultura:"Sorgo",variedade:"K200 / 1G100",dose100kg:"Beneficiado",kitSulco:"",obs:"K200 Pivots 40/80/57 - 15kg sem/ha"},
];

function PlanejamentoTable({data, setData, tipo, cultureColors, onGerarCotacao, onGerarCotacaoAdub, onEnviarMedias, obs, setObs, obs2, setObs2}) {
  const isVerao = tipo === "verao";
  const cor = isVerao ? "#1a5c2e" : "#5c4a00";
  const culturaOpts = isVerao
    ? ["Soja","Milho","Feijão","Trigo","Sorgo"]
    : ["Milho","Feijão Irrigado","Trigo","Sorgo","Milho Irrigado","Milho Semente","Milho Sequeiro"];
  const total = data.reduce((s,r)=>s+(r.area||0),0);
  const [genMsg, setGenMsg] = useState(null);
  const [genAdubMsg, setGenAdubMsg] = useState(null);
  const [enviarMsg, setEnviarMsg] = useState(null);

  // Mexer na data de plantio ou no ciclo recalcula a previsão de colheita na hora. A previsão
  // continua um campo gravado e editável — outras telas (Colheita, Áreas, resumos) leem ela do
  // lote, então calcular só na exibição deixaria essas telas vendo campo vazio.
  // Digitar direto na previsão sobrescreve normalmente; ela volta a ser calculada na próxima vez
  // que a data ou o ciclo mudarem.
  function upd(i, field, val) {
    setData(d => d.map((r,ri) => {
      if (ri !== i) return r;
      const novo = { ...r, [field]: ["area","ciclo","populacao"].includes(field) ? (parseFloat(val)||0) : val };
      if (field === "dataPlantio" || field === "ciclo") {
        const prev = calcPrevisaoColheita(novo.dataPlantio, novo.ciclo);
        if (prev) novo.previsaoColheita = prev;
      }
      return novo;
    }));
  }
  // Linha que já tem data de plantio e ciclo, mas está com a previsão em branco, ganha a previsão
  // calculada sozinha — senão o lote antigo só seria preenchido no dia em que alguém reeditasse a
  // célula, e a tela abriria com a coluna vazia sem motivo.
  // Só preenche o que está EM BRANCO: previsão digitada à mão nunca é sobrescrita aqui.
  useEffect(() => {
    const falta = r => !(r.previsaoColheita||"").trim() && calcPrevisaoColheita(r.dataPlantio, r.ciclo);
    if (!data.some(falta)) return;
    setData(d => d.map(r => falta(r) ? { ...r, previsaoColheita: calcPrevisaoColheita(r.dataPlantio, r.ciclo) } : r));
    // eslint-disable-next-line
  }, [data]);
  function addLote() {
    setData(d => [...d, isVerao
      ? { id:newId(), lote:"", area:0, cultura:culturaOpts[0], variedade:"", adubacao:"", kcl:"", ciclo:0, populacao:0, unidadeQtd:"bag", dataPlantio:"", previsaoColheita:"", obs:"" }
      : { id:newId(), lote:"", area:0, cultura:culturaOpts[0], variedade:"", adubacaoPlantio:"", cobertura:"", nCobertura:"", ciclo:0, populacao:0, unidadeQtd:"saco", dataPlantio:"", previsaoColheita:"", obs:"" }
    ]);
  }
  // Divide um lote/pivô ao meio: usado quando duas variedades são plantadas na mesma área física
  // (ex: metade de um pivô com uma variedade, metade com outra). Mantém o nome do lote e os demais
  // dados como base nas duas linhas, com a área dividida — a segunda linha fica com variedade em
  // branco pra preencher.
  function dividirLote(i) {
    setData(d => {
      const row = d[i];
      const metade = (row.area||0)/2;
      const nd = [...d];
      nd[i] = { ...row, area:metade };
      nd.splice(i+1, 0, { ...row, id:newId(), area:metade, variedade:"" });
      return nd;
    });
  }
  function gerarCotacao() {
    const n = onGerarCotacao(data, isVerao);
    setGenMsg(n);
    setTimeout(()=>setGenMsg(null), 4000);
  }
  function gerarCotacaoAdub() {
    const n = onGerarCotacaoAdub(mediasPorCultura, isVerao);
    setGenAdubMsg(n);
    setTimeout(()=>setGenAdubMsg(null), 4000);
  }
  const cols = isVerao
    ? [["lote","Lote / Fazenda","text",120],["area","Área (ha)","number",65],["cultura","Cultura","select"],["variedade","Variedade","text",100],
       ["adubacao","Adubação","text",100,"center"],["kcl","KCl","text",80,"center"],["ciclo","Ciclo (d)","number",55],["populacao","Pop.(sem/m)","number",55,"center","center"],
       ["quantidade","Quantidade","calc",70,"center","center",true],["unidadeQtd","Unid.","unit",60,null,null,true],
       ["dataPlantio","Data Plantio","text",80],["previsaoColheita","Prev. Colheita","text",80,null,null,true]]
    : [["lote","Lote / Fazenda","text",120],["area","Área (ha)","number",65],["cultura","Cultura","select"],["variedade","Variedade","text",100],
       ["adubacaoPlantio","Adubação","text",90,"center"],["cobertura","KCl","text",90,"center"],["nCobertura","N Cobertura","text",90,"center"],
       ["ciclo","Ciclo (d)","number",55],["populacao","Pop.(sem/m)","number",55,"center","center"],["quantidade","Quantidade","calc",70,"center","center",true],["unidadeQtd","Unid.","unit",60,null,null,true],
       ["dataPlantio","Data Plantio","text",80],["previsaoColheita","Prev. Colheita","text",80,null,null,true]];

  // Largura de cada coluna NO PAPEL, em proporção — sem isso (table-layout:fixed reparte em
  // partes iguais) a coluna Área ficava do mesmo tamanho que Lote ou Adubação, sobrando espaço
  // vazio nela e faltando nas colunas de texto longo. Área ganha um peso bem menor aqui: no papel
  // ela só mostra um número curto ("158,0"), não precisa da largura de uma caixa de digitar.
  // Calculado só sobre as colunas que aparecem impressas — as escondidas (Quantidade, Unid.,
  // Prev. Colheita) não disputam largura nenhuma.
  const colsImpressao = cols.filter(c => !c[6]);
  const pesoImpressao = c => c[0]==="area" ? 44 : (c[3] || 70);
  const somaPesos = colsImpressao.reduce((s,c) => s+pesoImpressao(c), 0);
  const larguraImpressaoPct = c => c[6] ? null : (pesoImpressao(c)/somaPesos*100);

  // Exporta o Planejamento de Campo em .xlsx — documento pra circular fora do app, então segue
  // o mesmo recorte de colunas da impressão (Quantidade, Unidade e Prev. Colheita ficam de fora,
  // são só uso interno) e acrescenta a linha de TOTAL e as Observações da safra abaixo da tabela.
  function exportarPlanoPlanilha() {
    // Mesmo recorte de colunas da impressão: Quantidade, Unidade e Prev. Colheita ficam de fora
    // — não porque não coubessem (aqui não tem limite de largura), mas porque são informação só
    // de uso interno, que continua arquivada no app e não precisa ir em documento pra fora.
    const colsExport = colsImpressao;
    const COLS = colsExport.map(c => c[1]);
    const linha = row => colsExport.map(([field,,type]) => {
      if (type==="calc") { const q = calcQtdSementes(row); return q!=null ? q : ""; }
      if (type==="unit") return row.unidadeQtd || unidadePadraoSemente(row.cultura);
      return row[field] ?? "";
    });
    const titulo = `GC AGRO — PLANEJAMENTO DE CAMPO · ${isVerao?"SAFRA VERÃO":"SAFRINHA/INVERNO"}`;
    const subtitulo = `${data.length} lote(s) · ${fmtN(total,1)} ha · gerada em ${new Date().toLocaleDateString("pt-BR")}`;
    const linhaTotal = colsExport.map((c,ci) => ci===0 ? "TOTAL" : ci===1 ? total : "");
    const textoObs = [obs,obs2].map(t=>(t||"").trim()).filter(Boolean).join("\n");

    const LIN_CAB = 3;
    const LIN_TOTAL = LIN_CAB + 1 + data.length;
    const temObs = !!textoObs;
    const LIN_OBS_TITULO = LIN_TOTAL + 2;   // uma linha em branco de respiro antes
    const LIN_OBS_TEXTO = LIN_OBS_TITULO + 1;

    const aoa = [[titulo],[subtitulo],[],COLS, ...data.map(linha), linhaTotal];
    if (temObs) { aoa.push([]); aoa.push(["Observações da safra"]); aoa.push([textoObs]); }
    const ws = XLSX.utils.aoa_to_sheet(aoa);
    const cel = (r,c) => XLSX.utils.encode_cell({r,c});

    ws["!merges"] = [0,1].map(r => ({ s:{r,c:0}, e:{r,c:COLS.length-1} }));
    if (temObs) {
      ws["!merges"].push({ s:{r:LIN_OBS_TITULO,c:0}, e:{r:LIN_OBS_TITULO,c:COLS.length-1} });
      ws["!merges"].push({ s:{r:LIN_OBS_TEXTO,c:0}, e:{r:LIN_OBS_TEXTO,c:COLS.length-1} });
    }
    ws["!cols"] = colsExport.map(c => ({ wch: Math.max(10, Math.round((c[3]||80)/7)) }));
    ws["!rows"] = [{hpt:26},{hpt:17},{hpt:6}];
    ws["!autofilter"] = { ref:`${cel(LIN_CAB,0)}:${cel(LIN_TOTAL-1,COLS.length-1)}` };

    ws[cel(0,0)].s = { fill:{patternType:"solid",fgColor:{rgb:XLS_VERDE_ESC}},
      font:{bold:true,sz:15,color:{rgb:"FFFFFF"}}, alignment:{horizontal:"center",vertical:"center"} };
    ws[cel(1,0)].s = { fill:{patternType:"solid",fgColor:{rgb:XLS_VERDE}},
      font:{sz:10,color:{rgb:"D7EBD9"}}, alignment:{horizontal:"center",vertical:"center"} };
    COLS.forEach((_,c) => {
      ws[cel(LIN_CAB,c)].s = { fill:{patternType:"solid",fgColor:{rgb:XLS_VERDE}},
        font:{bold:true,sz:11,color:{rgb:"FFFFFF"}}, border:xlsBordas(),
        alignment:{horizontal:"center",vertical:"center",wrapText:true} };
    });
    data.forEach((_,i) => {
      const r = LIN_CAB + 1 + i;
      const zebra = i % 2 ? "F7F9F7" : "FFFFFF";
      colsExport.forEach((c,ci) => {
        const k = cel(r,ci);
        if (!ws[k]) ws[k] = {t:"s", v:""};
        ws[k].s = { fill:{patternType:"solid",fgColor:{rgb:zebra}}, font:{sz:10,color:{rgb:"222222"}},
          border:xlsBordas(), alignment:{ horizontal: ci===0 ? "left" : "center", vertical:"center" } };
        if (c[2]==="number" || c[2]==="calc") ws[k].z = "#,##0.0";
      });
    });
    colsExport.forEach((c,ci) => {
      const k = cel(LIN_TOTAL,ci);
      if (!ws[k]) ws[k] = {t:"s", v:""};
      ws[k].s = { fill:{patternType:"solid",fgColor:{rgb:XLS_VERDE}}, font:{bold:true,sz:10,color:{rgb:"FFFFFF"}},
        border:xlsBordas(), alignment:{ horizontal: ci===0 ? "left" : "center", vertical:"center" } };
      if (ci===1) ws[k].z = "#,##0.0";
    });
    if (temObs) {
      ws[cel(LIN_OBS_TITULO,0)].s = { font:{bold:true,sz:11,color:{rgb:XLS_VERDE_ESC}} };
      ws[cel(LIN_OBS_TEXTO,0)].s = { font:{sz:10,color:{rgb:"333333"}}, alignment:{wrapText:true,vertical:"top"} };
      ws["!rows"][LIN_OBS_TEXTO] = { hpt: Math.max(20, textoObs.split("\n").length*14) };
    }
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, isVerao ? "Verão" : "Inverno");
    XLSX.writeFile(wb, `Plano_Campo_${isVerao?"Verao":"Inverno"}`.replace(/[\/\\]/g,"-")+".xlsx");
  }

  // PDF pronto do Planejamento de Campo — mesmo conteúdo da planilha exportada (título, resumo,
  // tabela com o recorte de colunas da impressão, TOTAL e Observações da safra), mas com as cores
  // gravadas no próprio PDF. Imprimindo a planilha pelo iPhone o verde some (a visualização do iOS
  // descarta cor de fundo de célula na impressão); o PDF sai do jeito que está. A4 paisagem; se
  // não couber numa página, o cabeçalho da tabela se repete na seguinte.
  function exportarPlanoPDF() {
    const jsPDF = window.jspdf && window.jspdf.jsPDF;
    if (!jsPDF) { alert("Não consegui carregar a biblioteca de PDF. Verifique sua internet e recarregue a página."); return; }
    const rgb = hex => [0,2,4].map(i => parseInt(hex.slice(i,i+2),16));
    const verde = rgb(XLS_VERDE), verdeEsc = rgb(XLS_VERDE_ESC);
    const valor = (row, field, type) => {
      const v = row[field];
      if (v==null || v==="") return "";
      if (field==="area") return fmtN(v,1);
      if (type==="number") return String(v).replace(".",",");
      return String(v);
    };
    const textoObs = [obs,obs2].map(t=>(t||"").trim()).filter(Boolean).join("\n");

    const doc = new jsPDF({ orientation:"landscape", unit:"mm", format:"a4" });
    const larg = doc.internal.pageSize.getWidth(), m = 10;
    doc.setFillColor(...verdeEsc); doc.rect(m, m, larg-2*m, 10, "F");
    doc.setTextColor(255,255,255); doc.setFont("helvetica","bold"); doc.setFontSize(13);
    doc.text(`GC AGRO — PLANEJAMENTO DE CAMPO · ${isVerao?"SAFRA VERÃO":"SAFRINHA/INVERNO"}`, larg/2, m+6.8, { align:"center" });
    doc.setTextColor(102,102,102); doc.setFont("helvetica","italic"); doc.setFontSize(9);
    doc.text(`${data.length} lote(s) · ${fmtN(total,1)} ha · gerada em ${new Date().toLocaleDateString("pt-BR")}`, larg/2, m+15, { align:"center" });

    doc.autoTable({
      startY: m+19, margin:{ left:m, right:m },
      head: [colsImpressao.map(c => c[1])],
      body: data.map(row => colsImpressao.map(([field,,type]) => valor(row, field, type))),
      foot: [colsImpressao.map(([field],ci) => ci===0 ? "TOTAL" : field==="area" ? fmtN(total,1) : "")],
      showFoot: "lastPage",
      theme: "grid",
      styles: { font:"helvetica", fontSize:8.5, cellPadding:1.4, lineColor:[200,200,200], lineWidth:0.15, textColor:[34,34,34], halign:"center", valign:"middle" },
      headStyles: { fillColor:verde, textColor:[255,255,255], fontStyle:"bold" },
      footStyles: { fillColor:verde, textColor:[255,255,255], fontStyle:"bold" },
      alternateRowStyles: { fillColor:[247,249,247] },
      columnStyles: { 0:{ halign:"left" } },
      didParseCell: d => { if (d.section==="foot" && d.column.index===0) d.cell.styles.halign = "left"; },
    });

    if (textoObs) {
      const alt = doc.internal.pageSize.getHeight();
      let y = doc.lastAutoTable.finalY + 8;
      doc.setFontSize(9); doc.setFont("helvetica","normal");
      const linhas = doc.splitTextToSize(textoObs, larg-2*m);
      if (y + 6 + linhas.length*4 > alt - m) { doc.addPage(); y = m + 4; }
      doc.setTextColor(...verdeEsc); doc.setFont("helvetica","bold"); doc.setFontSize(11);
      doc.text("Observações da safra", m, y);
      doc.setTextColor(51,51,51); doc.setFont("helvetica","normal"); doc.setFontSize(9);
      doc.text(linhas, m, y+5.5);
    }

    doc.save(`Plano_Campo_${isVerao?"Verao":"Inverno"}.pdf`);
  }

  // Taxa média de Adubação, KCl e (no Inverno) N de Cobertura (kg/ha), ponderada pela área de cada lote, separada por cultura.
  const campoAdubacao = isVerao ? "adubacao" : "adubacaoPlantio";
  const campoKcl = isVerao ? "kcl" : "cobertura";
  const campoNCob = isVerao ? null : "nCobertura";
  const mediasPorCultura = useMemo(() => {
    const grupos = {};
    data.forEach(r => {
      const c = r.cultura; if (!c) return;
      // Lote de campo de semente não é produção comercial — não entra na média de dose por
      // cultura (ex: Milho semente distorceria a média do Milho comercial). Checa "campo" e
      // "semente" separados (não a frase exata) pra pegar variações tipo "Campo Semente",
      // "Semente - Campo" etc.
      const vNorm = normalizarNome(r.variedade);
      if (vNorm.includes("campo") && vNorm.includes("semente")) return;
      const area = r.area||0;
      if (!grupos[c]) grupos[c] = { area:0, adubKg:0, kclKg:0, nCobKg:0, nomeAdub:"" };
      grupos[c].area += area;
      grupos[c].adubKg += extrairDoseKg(r[campoAdubacao]) * area;
      grupos[c].kclKg += extrairDoseKg(r[campoKcl]) * area;
      if (campoNCob) grupos[c].nCobKg += extrairDoseKg(r[campoNCob]) * area;
      // Nome do produto de Adubação, lido do primeiro lote que tiver um escrito — pra usar
      // como nome do produto base na Programação, em vez de manter um nome antigo lá.
      if (!grupos[c].nomeAdub) { const n = extrairNomeAdubacao(r[campoAdubacao]); if (n) grupos[c].nomeAdub = n; }
    });
    return Object.entries(grupos)
      .filter(([,g])=>g.area>0)
      .map(([cultura,g]) => ({ cultura, area:g.area, mediaAdub:g.adubKg/g.area, mediaKcl:g.kclKg/g.area,
        mediaNCob: campoNCob ? g.nCobKg/g.area : null, nomeAdub:g.nomeAdub }));
  }, [data, campoAdubacao, campoKcl, campoNCob]);

  // ── Importar planilha (Lote,Texto) pra preencher um campo agronômico (Adubação, KCl...)
  // em massa — usada quando a consultoria de fertilidade ou o grupo de compras manda uma
  // recomendação/fechamento pra lançar no Planejamento sem digitar lote por lote. ──
  const CAMPOS_IMPORTAVEIS = cols.filter(c => c[2]==="text" && !["lote","variedade","dataPlantio","previsaoColheita"].includes(c[0]));
  const [showImportCsv, setShowImportCsv] = useState(false);
  const [importCampo, setImportCampo] = useState(CAMPOS_IMPORTAVEIS[0]?.[0]);
  const [importPreview, setImportPreview] = useState(null); // [{loteCsv, texto, matchIdx}]
  const [importErro, setImportErro] = useState("");
  async function handleImportCsvFile(file) {
    setImportErro(""); setImportPreview(null);
    try {
      const rows = await readSpreadsheetRows(file);
      const parsed = rows.map(row => {
        const mapped = mapRowByAliases(row, { lote:["lote","talhao"], texto:["texto","valor","dose","adubacao","kcl"] });
        return { loteCsv: (mapped.lote||"").toString().trim(), texto: (mapped.texto||"").toString().trim() };
      }).filter(r => r.loteCsv);
      if (!parsed.length) { setImportErro("Nenhuma linha reconhecida. O arquivo precisa ter colunas \"Lote\" e \"Texto\"."); return; }
      const preview = parsed.map(r => {
        const norm = normalizarLote(r.loteCsv);
        const matchIdx = data.findIndex(d => normalizarLote(d.lote)===norm);
        return { ...r, matchIdx };
      });
      setImportPreview(preview);
    } catch (err) {
      setImportErro("Erro ao ler o arquivo: " + err.message);
    }
  }
  function confirmarImportCsv() {
    setData(d => {
      const nd = [...d];
      importPreview.forEach(row => {
        if (row.matchIdx!=null && row.matchIdx>=0) nd[row.matchIdx] = { ...nd[row.matchIdx], [importCampo]: row.texto };
      });
      return nd;
    });
    setShowImportCsv(false); setImportPreview(null);
  }

  return (
    <div style={{padding:14}}>
      <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:12,flexWrap:"wrap",gap:8}}>
        <div style={{fontSize:16,fontWeight:800,color:cor}}>🗺️ Planejamento de Campo — {isVerao?"Safra Verão":"Safrinha/Inverno"}</div>
        <div className="print-hide" style={{display:"flex",gap:8,flexWrap:"wrap"}}>
          <button onClick={exportarPlanoPlanilha} disabled={!data.length}
            title="Exporta em .xlsx — todas as colunas, inclusive as que não cabem impressas."
            style={{padding:"7px 14px",background:"#1565C0",border:"none",borderRadius:6,color:"#fff",fontSize:12,fontWeight:700,cursor:data.length?"pointer":"default",opacity:data.length?1:0.5}}>📊 Exportar planilha</button>
          <button onClick={exportarPlanoPDF} disabled={!data.length}
            title="Baixa o PDF deste Planejamento, já com as cores — pra imprimir pelo celular sem o verde sumir."
            style={{padding:"7px 14px",background:"#c62828",border:"none",borderRadius:6,color:"#fff",fontSize:12,fontWeight:700,cursor:data.length?"pointer":"default",opacity:data.length?1:0.5}}>📄 Exportar PDF</button>
          <button onClick={gerarCotacao} style={{padding:"7px 14px",background:"#2e7d32",border:"none",borderRadius:6,color:"#fff",fontSize:12,fontWeight:700,cursor:"pointer"}}>📋 Gerar Cotação</button>
          {CAMPOS_IMPORTAVEIS.length>0 && (
            <button onClick={()=>{setImportCampo(CAMPOS_IMPORTAVEIS[0][0]);setImportPreview(null);setImportErro("");setShowImportCsv(true);}}
              style={{padding:"7px 14px",background:"#1565C0",border:"none",borderRadius:6,color:"#fff",fontSize:12,fontWeight:700,cursor:"pointer"}}>📥 Importar planilha</button>
          )}
          <button onClick={addLote} style={{padding:"7px 14px",background:cor,border:"none",borderRadius:6,color:"#fff",fontSize:12,fontWeight:700,cursor:"pointer"}}>+ Lote</button>
        </div>
      </div>
      {genMsg!==null && (
        <div style={{padding:"8px 14px",background:"var(--t-bg-e8f5e9, #e8f5e9)",color:"var(--t-fg-2e7d32, #2e7d32)",borderRadius:6,fontSize:12,marginBottom:12}}>
          ✓ Quantidades enviadas para a Cotação de Sementes: {genMsg} variedade(s) nova(s).
        </div>
      )}
      <div style={{background:"var(--t-bg-ffffff, #fff)",borderRadius:10,overflow:"hidden",boxShadow:"0 1px 4px rgba(0,0,0,0.08)"}}>
        {/* print-wide: no papel a tabela precisa da largura inteira, mesmo em tela estreita —
            sem isso, imprimindo do celular em retrato, a rolagem horizontal cortava as colunas
            que não cabiam na tela. Funciona bem de computador; do celular a página tem que estar
            larga o bastante mesmo assim (deitada), porque o aparelho decide o tamanho do papel,
            não o app. */}
        <div className="print-wide" style={{overflowX:"auto"}}>
          <table className="print-tight" style={{width:"100%",borderCollapse:"collapse",fontSize:11}}>
            <thead>
              <tr style={{background:cor,color:"#fff"}}>
                {[...cols.map(c=>[c[1],c[6],larguraImpressaoPct(c)]),["","print-hide",null]].map(([h,printHide,pct])=>(
                  <th key={h} className={printHide?"print-hide":undefined}
                    style={{padding:"8px 8px",textAlign:"center",fontSize:9,textTransform:"uppercase",letterSpacing:1,whiteSpace:"nowrap",...(pct!=null?{width:pct+"%"}:null)}}>{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {data.map((row,i)=>{
                const bg = i%2===0?"var(--t-bg-ffffff, #fff)":"var(--t-bg-f9f9f9, #f9f9f9)";
                const cc = (cultureColors[row.cultura]) || { light:"#f5f5f5", bg:"#546e7a" };
                return (
                  <tr key={row.id||i} style={{background:bg}}>
                    {cols.map(([field,,type,width,headerAlign,dataAlign,printHide])=>(
                      <td key={field} className={printHide?"print-hide":undefined} style={{padding:"3px 5px"}}>
                        {type==="select" ? (
                          <select value={row[field]||culturaOpts[0]} onChange={e=>upd(i,field,e.target.value)}
                            style={{width:"100%",padding:"3px 5px",border:"1px solid var(--t-bd-dddddd, #ddd)",borderRadius:3,fontSize:11,background:tc(cc.light,"bg"),color:tc(cc.bg,"fg"),fontWeight:700,textAlign:"center",textAlignLast:"center"}}>
                            {culturaOpts.map(c=><option key={c}>{c}</option>)}
                          </select>
                        ) : type==="calc" ? (
                          (()=>{ const qtd=calcQtdSementes(row); return (
                            <div style={{padding:"3px 5px",textAlign:dataAlign||"center",fontWeight:qtd!=null?700:400,color:qtd!=null?tc(cc.bg,"fg"):"var(--t-fg-bbbbbb, #bbb)",minWidth:width||70}} title={qtd!=null?"Calculado: População × 20000 × Área ÷ sementes por unidade, +3% de margem em cima da quantidade em sc/bag":"Fórmula disponível apenas para Soja e Milho"}>
                              {qtd!=null?fmtN(qtd,1):"—"}
                              {(()=>{ const fs = bagsESacosSemente(row); const emb = embalagemBagSaco(row.cultura); return fs && <div data-feijao-bags="1" style={{fontSize:10,fontWeight:700,color:"var(--t-fg-6d4c41, #6d4c41)",whiteSpace:"nowrap"}} title={`Bag = ${fmtN(emb.bag,0)} sementes · saco = ${fmtN(emb.saco,0)} sementes`}>{fs.texto}</div>; })()}
                            </div>
                          );})()
                        ) : type==="unit" ? (
                          <select value={row.unidadeQtd||unidadePadraoSemente(row.cultura)} onChange={e=>upd(i,"unidadeQtd",e.target.value)}
                            style={{width:"100%",padding:"3px 5px",border:"1px solid var(--t-bd-dddddd, #ddd)",borderRadius:3,fontSize:11,textAlign:"center",textAlignLast:"center"}}>
                            <option value="bag">bag</option>
                            <option value="saco">saco</option>
                          </select>
                        ) : (<>
                          <input className="print-hide" type={type} value={row[field]||(type==="number"?"":"")} onChange={e=>upd(i,field,e.target.value)}
                            placeholder={field.startsWith("data")||field==="previsaoColheita"?"dd/mm/aaaa":""}
                            style={{width:"100%",minWidth:width||(type==="number"?55:80),padding:"3px 5px",border:"1px solid var(--t-bd-dddddd, #ddd)",borderRadius:3,fontSize:11,textAlign:dataAlign||"center"}}/>
                          {/* Versão só pra impressão: <input> não quebra linha mesmo com CSS —
                              texto maior que a caixa fica cortado por dentro, invisível. Isto é
                              texto comum, que quebra linha normal: nunca perde conteúdo, na pior
                              das hipóteses a linha fica mais alta. */}
                          {/* Mesma regra do input: valor "falsy" (0, "", null) mostra em branco — é
                              assim que o campo sinaliza "ainda não preenchido", inclusive pra
                              número (Ciclo 0 não é um ciclo real, é campo vazio). */}
                          <div className="print-only" style={{textAlign:dataAlign||"center",wordBreak:"break-word"}}>
                            {type==="number" ? (row[field] ? fmtN(row[field],1) : "") : (row[field]||"")}
                          </div>
                        </>)}
                      </td>
                    ))}
                    <td className="print-hide" style={{padding:"3px 4px",textAlign:"center",whiteSpace:"nowrap"}}>
                      <button onClick={()=>dividirLote(i)} title="Dividir este lote/pivô ao meio (duas variedades na mesma área)" style={{background:"none",border:"none",color:tc(cc.bg,"fg"),cursor:"pointer",fontSize:13,marginRight:6}}>🔀</button>
                      <button onClick={()=>{if(window.confirm(`Remover lote "${row.lote||"sem nome"}"?`))setData(d=>d.filter((_,ri)=>ri!==i));}} style={{background:"none",border:"none",color:"#e57373",cursor:"pointer",fontSize:13}}>✕</button>
                    </td>
                  </tr>
                );
              })}
              {data.length===0 && <tr><td colSpan={cols.length+1} style={{padding:"20px",textAlign:"center",color:"var(--t-fg-bbbbbb, #bbb)",fontSize:12}}>Nenhum lote cadastrado.</td></tr>}
            </tbody>
            <tfoot>
              <tr style={{background:cor,color:"#fff",fontWeight:700}}>
                <td style={{padding:"7px 8px",fontSize:11}}>TOTAL</td>
                <td style={{padding:"7px 8px",textAlign:"right",fontSize:12}}>{fmtN(total,1)} ha</td>
                <td colSpan={cols.length-1}></td>
              </tr>
            </tfoot>
          </table>
        </div>
      </div>

      {mediasPorCultura.length>0 && (
        <div className="print-hide" style={{background:"var(--t-bg-ffffff, #fff)",borderRadius:10,padding:14,marginTop:12,boxShadow:"0 1px 4px rgba(0,0,0,0.08)"}}>
          <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:10,flexWrap:"wrap",gap:8}}>
            <div style={{fontSize:12,fontWeight:700,color:cor,textTransform:"uppercase",letterSpacing:1}}>⚖️ Taxa média de Adubação{isVerao?" e KCl":", KCl e N Cobertura"} (kg/ha) por cultura</div>
            <div style={{display:"flex",gap:8,flexWrap:"wrap"}}>
              <button onClick={gerarCotacaoAdub} title="Manda a taxa média planejada pra Cotação de Adubação, antes de comprar nada"
                style={{padding:"6px 12px",background:"none",border:"1px dashed "+cor,color:cor,borderRadius:6,fontSize:11,fontWeight:700,cursor:"pointer"}}>📋 Gerar Cotação de Adubos</button>
              <button onClick={()=>{ const rel = onEnviarMedias(mediasPorCultura, isVerao); setEnviarMsg(rel); }}
                style={{padding:"6px 12px",background:cor,border:"none",borderRadius:6,color:"#fff",fontSize:11,fontWeight:700,cursor:"pointer"}}>📤 Enviar médias pra Programação</button>
            </div>
          </div>
          {genAdubMsg!==null && (
            <div style={{padding:"8px 14px",background:"var(--t-bg-e8f5e9, #e8f5e9)",color:"var(--t-fg-2e7d32, #2e7d32)",borderRadius:6,fontSize:12,marginBottom:10}}>
              ✓ {genAdubMsg>0 ? `${genAdubMsg} produto(s) novo(s) enviado(s) pra Cotação de Adubação.` : "Nenhum produto novo — já estavam todos na Cotação de Adubação."}
            </div>
          )}
          <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fit,minmax(150px,1fr))",gap:10}}>
            {mediasPorCultura.map(m=>{
              const cc = cultureColors[m.cultura] || { bg:cor, light:"#f5f5f5" };
              return (
                <div key={m.cultura} style={{background:tc(cc.light,"bg"),borderRadius:8,padding:"10px 12px",borderLeft:`3px solid ${cc.bg}`}}>
                  <div style={{fontSize:12,fontWeight:700,color:tc(cc.bg,"fg"),marginBottom:4}}>{m.cultura} <span style={{fontWeight:400,fontSize:10,color:"var(--t-fg-888888, #888)"}}>({fmtN(m.area,1)} ha)</span></div>
                  <div style={{fontSize:11,color:"var(--t-fg-555555, #555)"}}>Adubação: <b>{fmtN(m.mediaAdub,1)} kg/ha</b></div>
                  <div style={{fontSize:11,color:"var(--t-fg-555555, #555)"}}>KCl: <b>{fmtN(m.mediaKcl,1)} kg/ha</b></div>
                  {m.mediaNCob!=null && <div style={{fontSize:11,color:"var(--t-fg-555555, #555)"}}>N Cobertura: <b>{fmtN(m.mediaNCob,1)} kg/ha</b></div>}
                </div>
              );
            })}
          </div>
          {enviarMsg && (
            <div style={{marginTop:12,padding:"10px 12px",background:"var(--t-bg-f5f5f5, #f5f5f5)",borderRadius:8,fontSize:11}}>
              {enviarMsg.map((linha,i)=><div key={i} style={{color:linha.startsWith("⚠")?"var(--t-fg-c62828, #c62828)":"var(--t-fg-2e7d32, #2e7d32)",marginBottom:3}}>{linha}</div>)}
            </div>
          )}
        </div>
      )}

      <div className="print-hide" style={{background:"var(--t-bg-ffffff, #fff)",borderRadius:10,padding:14,marginTop:12,boxShadow:"0 1px 4px rgba(0,0,0,0.08)"}}>
        <div style={{fontSize:12,fontWeight:700,color:cor,marginBottom:6,textTransform:"uppercase",letterSpacing:1}}>📝 Observações da safra</div>
        <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:10}}>
          <textarea value={obs||""} onChange={e=>setObs(e.target.value)} rows={4}
            placeholder="Anotações e testes realizados durante a safra..."
            style={{width:"100%",padding:"8px 10px",border:"1px solid var(--t-bd-dddddd, #ddd)",borderRadius:6,fontSize:12,resize:"vertical",boxSizing:"border-box",fontFamily:"system-ui",lineHeight:1.5}}/>
          <textarea value={obs2||""} onChange={e=>setObs2(e.target.value)} rows={4}
            placeholder="Continuação das anotações..."
            style={{width:"100%",padding:"8px 10px",border:"1px solid var(--t-bd-dddddd, #ddd)",borderRadius:6,fontSize:12,resize:"vertical",boxSizing:"border-box",fontFamily:"system-ui",lineHeight:1.5}}/>
        </div>
      </div>
      {/* Versão só pra impressão: o campo de digitar não imprime bem (corta o texto que passa da
          altura da caixa), então no PDF sai o texto corrido. Some quando não há nada escrito. */}
      {((obs||"").trim() || (obs2||"").trim()) && (
        <div className="print-only" style={{marginTop:12,pageBreakInside:"avoid"}}>
          <div style={{fontSize:12,fontWeight:700,color:cor,marginBottom:6,textTransform:"uppercase",letterSpacing:1}}>📝 Observações da safra</div>
          <div style={{fontSize:12,lineHeight:1.5,whiteSpace:"pre-wrap"}}>
            {[obs,obs2].map(t=>(t||"").trim()).filter(Boolean).join("\n")}
          </div>
        </div>
      )}

      {showImportCsv && (
        <div style={{position:"fixed",inset:0,background:"rgba(0,0,0,0.6)",display:"flex",alignItems:"center",justifyContent:"center",zIndex:1000,padding:16}}>
          <div style={{background:"var(--t-bg-ffffff, #fff)",borderRadius:12,padding:22,width:"min(720px,95vw)",maxHeight:"88vh",overflowY:"auto"}}>
            <div style={{fontSize:16,fontWeight:800,color:cor,marginBottom:4}}>📥 Importar planilha pro Planejamento</div>
            <div style={{fontSize:12,color:"var(--t-fg-888888, #888)",marginBottom:14}}>Arquivo .xlsx ou .csv com duas colunas: <b>Lote</b> e <b>Texto</b>. Cada lote reconhecido recebe o texto no campo escolhido abaixo.</div>

            <div style={{marginBottom:12}}>
              <div style={{fontSize:11,color:"var(--t-fg-888888, #888)",marginBottom:4}}>Campo a preencher</div>
              <select value={importCampo} onChange={e=>{setImportCampo(e.target.value);setImportPreview(null);}}
                style={{padding:"7px 10px",border:"1px solid var(--t-bd-cccccc, #ccc)",borderRadius:6,fontSize:13}}>
                {CAMPOS_IMPORTAVEIS.map(c => <option key={c[0]} value={c[0]}>{c[1]}</option>)}
              </select>
            </div>

            {!importPreview && (
              <input type="file" accept=".xlsx,.xls,.csv" onChange={e=>{ if(e.target.files[0]) handleImportCsvFile(e.target.files[0]); }}
                style={{fontSize:12,marginBottom:10}}/>
            )}
            {importErro && <div style={{padding:"8px 12px",background:"var(--t-bg-ffebee, #ffebee)",color:"var(--t-fg-c62828, #c62828)",borderRadius:6,fontSize:12,marginBottom:10}}>{importErro}</div>}

            {importPreview && (<>
              <div style={{fontSize:11,color:"var(--t-fg-888888, #888)",marginBottom:8}}>Confira o lote de cada linha antes de aplicar — corrija manualmente onde não bateu.</div>
              <div style={{maxHeight:"40vh",overflowY:"auto",border:"1px solid var(--t-bd-eeeeee, #eee)",borderRadius:8,marginBottom:14}}>
                <table style={{width:"100%",borderCollapse:"collapse",fontSize:12}}>
                  <thead>
                    <tr style={{background:"var(--t-bg-f5f5f5, #f5f5f5)"}}>
                      <th style={{padding:"6px 8px",textAlign:"left"}}>Linha da planilha</th>
                      <th style={{padding:"6px 8px",textAlign:"left"}}>Lote no Planejamento</th>
                      <th style={{padding:"6px 8px",textAlign:"left"}}>Texto a aplicar</th>
                    </tr>
                  </thead>
                  <tbody>
                    {importPreview.map((row,i)=>(
                      <tr key={i} style={{background:row.matchIdx<0?"var(--t-bg-fff8e1, #fff8e1)":i%2===0?"var(--t-bg-ffffff, #fff)":"var(--t-bg-fafafa, #fafafa)"}}>
                        <td style={{padding:"6px 8px",color:"var(--t-fg-666666, #666)"}}>{row.loteCsv}</td>
                        <td style={{padding:"6px 8px"}}>
                          <select value={row.matchIdx} onChange={e=>{
                              const v = parseInt(e.target.value);
                              setImportPreview(p => p.map((r,ri)=>ri===i?{...r,matchIdx:v}:r));
                            }}
                            style={{padding:"3px 5px",border:"1px solid var(--t-bd-cccccc, #ccc)",borderRadius:4,fontSize:12,width:"100%",
                              background:row.matchIdx<0?"var(--t-bg-fff3e0, #fff3e0)":"var(--t-bg-ffffff, #fff)"}}>
                            <option value={-1}>— não encontrado, pular —</option>
                            {data.map((d,di) => <option key={d.id||di} value={di}>{d.lote||"(sem nome)"}</option>)}
                          </select>
                        </td>
                        <td style={{padding:"6px 8px",fontWeight:600}}>{row.texto}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <div style={{fontSize:11,color:"var(--t-fg-999999, #999)",marginBottom:12}}>
                {importPreview.filter(r=>r.matchIdx>=0).length} de {importPreview.length} linha(s) serão aplicadas.
              </div>
            </>)}

            <div style={{display:"flex",gap:8,justifyContent:"flex-end"}}>
              <button onClick={()=>{setShowImportCsv(false);setImportPreview(null);}} style={{padding:"8px 16px",background:"var(--t-bg-eeeeee, #eee)",border:"none",borderRadius:6,fontSize:12,cursor:"pointer"}}>Cancelar</button>
              {importPreview && (
                <button onClick={confirmarImportCsv} disabled={!importPreview.some(r=>r.matchIdx>=0)}
                  style={{padding:"8px 16px",background:cor,border:"none",borderRadius:6,color:"#fff",fontSize:12,fontWeight:700,cursor:"pointer",opacity:importPreview.some(r=>r.matchIdx>=0)?1:0.5}}>
                  ✓ Aplicar
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function TSKitSulcoView({data, setData, titulo, cor, cultureColors, dProg, onRefazer}) {
  const culturas = [...new Set(data.map(r=>r.cultura))];
  const grouped = {};
  culturas.forEach(c=>{ grouped[c]=data.filter(r=>r.cultura===c); });

  function upd(id, field, val) { setData(d => d.map(r => r.id===id ? {...r,[field]:val} : r)); }
  function remover(id) { if (window.confirm("Remover este registro?")) setData(d => d.filter(r=>r.id!==id)); }
  // Começa já com os produtos comuns daquela cultura (sem variedade marcada) na Programação —
  // ponto de partida real pra editar, em vez de um texto de exemplo fixo.
  function adicionar(cultura) {
    const cult = cultura || "Soja";
    const comuns = produtosComunsTS(dProg, cult);
    setData(d => [...d, { id:newId(), cultura:cult, variedade:"", dose100kg:comuns.dose100kg, kitSulco:comuns.kitSulco, obs:"" }]);
  }
  // PDF pronto do TS / Kit Sulco — mesmo conteúdo do Word (faixa por cultura, e por variedade a
  // dose por 100 kg de semente, o kit sulco e a obs), com as cores gravadas no próprio PDF.
  // Imprimindo o Word pelo iPhone a visualização do iOS descarta cor de fundo; o PDF sai do jeito
  // que está. A4 em pé; cada variedade é um bloco que não se parte entre páginas.
  function exportarPDF() {
    const jsPDF = window.jspdf && window.jspdf.jsPDF;
    if (!jsPDF) { window.alert("Não consegui carregar a biblioteca de PDF. Verifique sua internet e recarregue a página."); return; }
    const hex = /^#[0-9a-f]{6}$/i.test(cor||"") ? cor : "#1a5c2e";
    const verde = [1,3,5].map(i => parseInt(hex.slice(i,i+2),16));
    const itens = t => (t||"").split("\n").map(l=>l.trim()).filter(Boolean).map(l=>"• "+l).join("\n");

    const doc = new jsPDF({ orientation:"portrait", unit:"mm", format:"a4" });
    const larg = doc.internal.pageSize.getWidth(), alt = doc.internal.pageSize.getHeight(), m = 12;
    const faixa = (texto, y, altura, tamanho, centro) => {
      doc.setFillColor(...verde); doc.rect(m, y, larg-2*m, altura, "F");
      doc.setTextColor(255,255,255); doc.setFont("helvetica","bold"); doc.setFontSize(tamanho);
      doc.text(texto, centro ? larg/2 : m+3, y+altura/2+tamanho*0.13, centro ? { align:"center" } : undefined);
    };
    faixa(`GC AGRO — ${String(titulo).toUpperCase()}`, m, 10, 13, true);
    doc.setTextColor(102,102,102); doc.setFont("helvetica","italic"); doc.setFontSize(9);
    doc.text(`gerado em ${new Date().toLocaleDateString("pt-BR")}`, larg/2, m+15, { align:"center" });
    let y = m + 20;

    // Quebra de página pensada pra folha que vai pro campo: as culturas vão uma atrás da outra
    // (duas pequenas podem dividir a folha), mas uma CULTURA que cabe numa folha nunca fica
    // partida em duas — se não couber no resto da página, desce inteira. Só a cultura maior que
    // uma folha inteira quebra, e mesmo assim entre variedades: cada bloco (variedade, ou kit
    // comum) desce inteiro se não couber, e a faixa da cultura nunca fica sozinha no pé. Pra saber se cabe, cada
    // bloco é medido antes, desenhado num PDF de rascunho. Bloco maior que uma página inteira não
    // tem como ficar inteiro — parte, e o nome dele entra no aviso no fim.
    const opcoesBloco = (tituloBloco, colunas, obs, vazio, comSubtitulo) => {
      const nCol = Math.max(1, colunas.length);
      const body = colunas.length ? [colunas.map(([,t]) => t)] : [[vazio]];
      if (obs) body.push([{ content:"Obs: "+obs, colSpan:nCol, styles:{ fontStyle:"italic", textColor:[102,102,102] } }]);
      const largCol = (larg-2*m)/nCol;
      return {
        margin:{ left:m, right:m }, theme:"grid", rowPageBreak:"avoid",
        head: [[{ content:tituloBloco, colSpan:nCol, styles:{ fillColor:[232,242,234], textColor:verde, halign:"left", fontSize:10 } }],
               ...(comSubtitulo && colunas.length ? [colunas.map(([nome]) => nome)] : [])],
        body,
        styles: { font:"helvetica", fontSize:9, cellPadding:2, lineColor:[210,210,210], lineWidth:0.15, textColor:[34,34,34], valign:"top" },
        headStyles: { fillColor:verde, textColor:[255,255,255], fontStyle:"bold" },
        columnStyles: Object.fromEntries([...Array(nCol)].map((_,i) => [i, { cellWidth:largCol }])),
        // Bloco normal nunca chega a partir (é medido e desce inteiro). Só o maior que uma folha
        // inteira parte — aí o cabeçalho se repete na folha seguinte, com "(continuação)" no título,
        // pra lista nunca começar numa página sem dizer de qual variedade é.
        showHead: "everyPage",
        willDrawCell: d => {
          if (d.section==="head" && d.row.index===0 && d.pageNumber > 1 && !String(d.cell.text).endsWith("(continuação)"))
            d.cell.text = [String(tituloBloco)+" (continuação)"];
        },
      };
    };
    const alturaBloco = opcoes => {
      // Rascunho com a mesma largura da A4 mas bem comprido: numa folha normal, bloco que não
      // coubesse pularia de página e a medida pegaria só o pedaço final.
      const rascunho = new jsPDF({ orientation:"portrait", unit:"mm", format:[larg, 5000] });
      rascunho.autoTable({ ...opcoes, startY:m });
      return rascunho.lastAutoTable.finalY - m;
    };
    const cabeUmaPagina = alt - 2*m;
    const grandes = [];
    const desenhar = ({ opcoes, rotulo }) => {
      const h = alturaBloco(opcoes);
      // Não cabe no resto da página: desce inteiro — a não ser que já esteja logo abaixo da faixa
      // da cultura (descer deixaria a faixa sozinha e não ganharia espaço nenhum).
      if (y + h > alt - m && y > m + 10.5) { doc.addPage(); y = m; }
      if (y + h > alt - m) grandes.push(rotulo);   // nem numa folha inteira cabe: vai partir
      doc.autoTable({ ...opcoes, startY:y });
      y = doc.lastAutoTable.finalY + 4;
    };

    let primeiraCultura = true;
    Object.entries(grouped).forEach(([cult,rows]) => {
      if (!rows.length) return;
      // Kit Sulco IGUAL em mais de uma variedade da cultura (ex.: milho com tratamento de semente
      // diferente por variedade, mas o mesmo kit) sai UMA vez só, depois dos tratamentos, dizendo
      // pra quais variedades vale. A comparação ignora ordem das linhas, maiúsculas e espaços.
      const chaveKit = t => (t||"").split("\n").map(l => l.trim().replace(/\s+/g," ").toLowerCase()).filter(Boolean).sort().join("\n");
      const porKit = {};
      rows.forEach(r => { const k = chaveKit(r.kitSulco); if (k) (porKit[k] = porKit[k] || []).push(r); });
      const kitsComuns = Object.values(porKit).filter(g => g.length > 1);
      const noKitComum = new Set(kitsComuns.flat());

      // Cada variedade: só a coluna que tem conteúdo — sem tratamento de semente (ex.: soja que não
      // vai ser tratada) sai só o Kit Sulco, e vice-versa. Se o kit dela é o comum, ele fica de fora
      // aqui; e se só tinha o kit (sem tratamento nem obs), a variedade nem ganha bloco próprio.
      const blocos = [];
      rows.forEach(r => {
        const ts = itens(r.dose100kg);
        const comum = noKitComum.has(r);
        if (comum && !ts && !r.obs) return;
        const colunas = [["Dose por 100 kg de semente", ts], ["Kit Sulco", comum ? "" : itens(r.kitSulco)]].filter(([,t]) => t);
        const rotulo = `${cult} — ${r.variedade||"Todas"}`;
        blocos.push({ rotulo, opcoes: opcoesBloco("Variedade: "+(r.variedade||"Todas"), colunas, r.obs,
          comum ? "Sem tratamento de semente" : "Sem tratamento de semente e sem kit sulco", true) });
      });
      kitsComuns.forEach(g => {
        const quais = g.length === rows.length ? "todas as variedades" : g.map(r => r.variedade||"Todas").join(", ");
        blocos.push({ rotulo:`${cult} — Kit Sulco (${quais})`, opcoes: opcoesBloco("Kit Sulco — "+quais, [["Kit Sulco", itens(g[0].kitSulco)]], "", "", false) });
      });
      if (!blocos.length) return;

      if (!primeiraCultura) y += 4;   // respiro entre uma cultura e a outra
      primeiraCultura = false;
      const alturas = blocos.map(b => alturaBloco(b.opcoes));
      const alturaCultura = 10 + alturas.reduce((s,h) => s + h + 4, 0) - 4;
      if (alturaCultura <= cabeUmaPagina) {
        if (y + alturaCultura > alt - m) { doc.addPage(); y = m; }        // cabe numa folha: vai inteira
      } else if (y + 10 + Math.min(alturas[0], cabeUmaPagina - 10) > alt - m) { doc.addPage(); y = m; }
      faixa(String(cult).toUpperCase(), y, 8, 11, false);
      y += 10;
      blocos.forEach(desenhar);
    });

    doc.save(String(titulo).normalize("NFD").replace(/[\u0300-\u036f]/g,"").replace(/[^a-zA-Z0-9]+/g,"_")+".pdf");
    if (grandes.length) window.alert("Atenção: estes blocos são maiores que uma página inteira e continuam na folha seguinte (com o título repetido como \"continuação\"):\n\n• " + grandes.join("\n• ") + "\n\nSe der, divida a lista de produtos dessa variedade.");
  }
  function exportarWord() {
    const verde = cor||"#1a5c2e";
    // Texto digitado (variedade, produto, obs) vai escapado — um "<" ou "&" quebrava o documento.
    const esc = t => String(t==null?"":t).replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;");
    // Faixa colorida como TABELA de uma célula com bgcolor, não como fundo de título (h1): o Word
    // trata isso como sombreamento de célula, que sai na impressão. Fundo de parágrafo via CSS
    // podia sumir no papel — e com a letra branca, o título inteiro desaparecia.
    const faixa = (texto, tamanho, centro) =>
      `<table width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse;margin:14px 0 6px;">`
      + `<tr><td bgcolor="${verde}" style="background:${verde};padding:6px 12px;${centro?"text-align:center;":""}">`
      + `<p style="margin:0;page-break-after:avoid"><span style="color:#ffffff;font-weight:bold;font-size:${tamanho};font-family:Arial,sans-serif;">${esc(texto)}</span></p>`
      + `</td></tr></table>`;
    let html = `<html><head><meta charset='utf-8'><style>
      body{font-family:Arial,sans-serif;margin:40px;color:#222;}
      h2{color:${verde};font-size:13px;margin:18px 0 4px;}
      p.rotulo{font-size:12px;font-weight:bold;margin:6px 0 2px;}
      p.item{font-size:12px;line-height:1.6;margin:0 0 0 18px;}
      .obs{font-size:11px;color:#666;}
      hr{border:none;border-top:1px solid #ddd;margin:12px 0;}
    </style></head><body>
    ${faixa(`GC Agro — ${titulo}`, "16px", true)}`;
    // Quebra de página pra folha de campo: as culturas vão uma atrás da outra, mas todo parágrafo
    // de uma cultura leva "page-break-after:avoid" — o Word lê como "Manter com o próximo" —,
    // menos o último dela: a cultura inteira desce junta pra próxima folha em vez de partir no
    // meio. Se a cultura sozinha for maior que uma folha, o Word quebra onde precisar.
    Object.entries(grouped).forEach(([cult,rows]) => {
      if (!rows.length) return;
      html += faixa(String(cult).toUpperCase(), "14px", false);
      rows.forEach((r, ri) => {
        const ultimaDaCultura = ri === rows.length - 1;
        const pars = [`<h2>Variedade: ${esc(r.variedade||"Todas")}</h2>`];
        const lista = (rotulo, texto) => {
          const linhas = String(texto||"").split("\n").map(l=>l.trim()).filter(Boolean);
          if (!linhas.length) return;
          pars.push(`<p class='rotulo'>${rotulo}</p>`);
          linhas.forEach(l => pars.push(`<p class='item'>• ${esc(l)}</p>`));
        };
        lista("Dose por 100 kg de Semente:", r.dose100kg);
        lista("Kit Sulco:", r.kitSulco);
        if (r.obs) pars.push(`<p class='obs'>Obs: ${esc(r.obs)}</p>`);
        const ultimo = ultimaDaCultura ? pars.length - 1 : pars.length;
        html += `<div style="page-break-inside:avoid">`
          + pars.map((p,i) => i < ultimo ? p.replace(/^<(\w+)/, `<$1 style="page-break-after:avoid"`) : p).join("")
          + `</div>` + (ultimaDaCultura ? `<hr>` : `<hr style="page-break-after:avoid">`);
      });
    });
    html += `</body></html>`;
    const blob = new Blob([html], {type:"application/msword"});
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url; a.download = titulo.replace(/[^a-zA-Z0-9]+/g,"_")+".doc";
    a.click(); URL.revokeObjectURL(url);
  }

  return (
    <div style={{padding:14}}>
      <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:14,flexWrap:"wrap",gap:8}}>
        <div style={{fontSize:16,fontWeight:800,color:cor||"var(--t-fg-1a3a1a, #1a3a1a)"}}>{titulo}</div>
        <div style={{display:"flex",gap:8,flexWrap:"wrap"}}>
          {/* Aparece sempre, inclusive sem nenhuma linha automática na tela: é justamente quando
              elas foram removidas que o usuário precisa refazer. */}
          <button onClick={()=>{
              const auto = data.filter(r=>r.origemKey).length;
              const manuais = data.filter(r=>!r.origemKey);
              if (!window.confirm(`Apagar ${auto} linha(s) que vieram da Programação e montar de novo, do jeito que a Programação está hoje?\n\nServe pra limpar variedade que sobrou de antes e não existe mais.\n\nFica um ponto de retorno salvo antes.`)) return;
              // Linha sem 🔗 (criada à mão, ou de antes de o TS ser automático) o Refazer não
              // reconhece como da Programação — é o que deixava variedade do ano passado na tela.
              let apagarManuais = false;
              if (manuais.length) {
                const nomes = manuais.map(r => `• ${r.cultura||"?"} — ${r.variedade||"(sem variedade)"}`).join("\n");
                apagarManuais = window.confirm(`Há ${manuais.length} linha(s) SEM 🔗 auto (criadas à mão, ou de safra anterior):\n\n${nomes}\n\nApagar estas também?\n\nOK = apagar · Cancelar = manter estas`);
              }
              onRefazer(apagarManuais);
            }}
            title="Apaga as linhas marcadas com 🔗 auto e remonta a partir da Programação. Linha criada à mão nesta tela não é afetada."
            style={{padding:"7px 14px",background:"var(--t-bg-fff3e0, #fff3e0)",border:"1px solid #ffb74d",borderRadius:6,color:"var(--t-fg-e65100, #e65100)",fontSize:12,fontWeight:700,cursor:"pointer"}}>🔄 Refazer da Programação</button>
          <button onClick={exportarPDF} title="Baixa o PDF do TS / Kit Sulco, já com as cores — pra imprimir pelo celular sem o verde sumir" style={{padding:"7px 14px",background:"#c62828",border:"none",borderRadius:6,color:"#fff",fontSize:12,fontWeight:700,cursor:"pointer"}}>📄 Exportar PDF</button>
          <button onClick={exportarWord} style={{padding:"7px 14px",background:"#1565C0",border:"none",borderRadius:6,color:"#fff",fontSize:12,fontWeight:700,cursor:"pointer"}}>📄 Exportar Word</button>
          <button onClick={()=>adicionar()} style={{padding:"7px 14px",background:cor||"#2e7d32",border:"none",borderRadius:6,color:"#fff",fontSize:12,fontWeight:700,cursor:"pointer"}}>+ Adicionar</button>
        </div>
      </div>
      <div className="print-hide" style={{fontSize:11,color:"var(--t-fg-888888, #888)",marginBottom:12,lineHeight:1.5}}>
        Linha com <b style={{color:"var(--t-fg-00695c, #00695c)"}}>🔗 auto</b> vem da Programação — os produtos se editam lá, na categoria TS ou Kit Sulco.
        O nome da variedade pode ser trocado aqui; trocado uma vez, ele para de acompanhar a Programação.
        <br/>
        Na Observação de cada produto, lá na Programação: <b>em branco</b> ou <b>"todas as variedades"</b> = vai em todas ·
        <b> "só Tormenta"</b> = vai só nela · <b>"exceto Tormenta / Neo 700 I2X tratada"</b> = vai em todas menos nessas.
        Qualquer outra anotação ("Nematicida", "225 hectares") é só lembrete e não separa variedade.
        <br/>
        Os textos aqui podem ser editados à mão. O campo que você mexer ganha <b style={{color:"var(--t-fg-e65100, #e65100)"}}>✏️ editado à mão</b> e
        para de acompanhar a Programação — <b>🔄 Refazer da Programação</b> volta ele pro automático.
      </div>
      {Object.entries(grouped).map(([cult,rows])=>{
        const cc = cultureColors[cult] || {bg:"#37474f",light:"#f5f5f5",accent:"#546e7a"};
        return (
          <div key={cult} style={{background:"var(--t-bg-ffffff, #fff)",borderRadius:10,overflow:"hidden",boxShadow:"0 1px 4px rgba(0,0,0,0.08)",marginBottom:12}}>
            <div style={{background:cc.bg,color:"#fff",padding:"10px 14px",fontWeight:700,fontSize:13}}>{cult}</div>
            {rows.map((row,i)=>(
              <div key={row.id} style={{padding:14,borderBottom:"1px solid var(--t-bd-f0f0f0, #f0f0f0)",background:i%2===0?"var(--t-bg-ffffff, #fff)":"var(--t-bg-fafafa, #fafafa)"}}>
                <div style={{marginBottom:8}}>
                  <div style={{fontSize:10,color:"var(--t-fg-888888, #888)",marginBottom:3,textTransform:"uppercase"}}>Cultura</div>
                  <select value={row.cultura} onChange={e=>upd(row.id,"cultura",e.target.value)}
                    style={{padding:"6px 8px",border:"1px solid var(--t-bd-dddddd, #ddd)",borderRadius:5,fontSize:12}}>
                    {["Soja","Milho","Feijão","Feijão Irrigado","Trigo","Sorgo"].map(c=><option key={c}>{c}</option>)}
                  </select>
                </div>
                <div style={{marginBottom:8}}>
                  <div style={{fontSize:10,color:"var(--t-fg-888888, #888)",marginBottom:3,textTransform:"uppercase",display:"flex",alignItems:"center",gap:6}}>
                    Variedade/Híbrido
                    {row.origemKey && <span title="Dose por 100kg e Kit Sulco vêm automáticos da Programação" style={{background:"var(--t-bg-e0f2f1, #e0f2f1)",color:"var(--t-fg-00695c, #00695c)",borderRadius:8,padding:"1px 7px",fontSize:9,textTransform:"none",fontWeight:700}}>🔗 auto</span>}
                    {!row.origemKey && <span data-ts-manual="1" title="Linha criada à mão (ou de safra anterior): não acompanha a Programação. O 🔄 Refazer pergunta se apaga." style={{background:"var(--t-bg-fff3e0, #fff3e0)",color:"var(--t-fg-b26a00, #b26a00)",borderRadius:8,padding:"1px 7px",fontSize:9,textTransform:"none",fontWeight:700}}>✋ à mão</span>}
                  </div>
                  <input value={row.variedade||""} onChange={e=>upd(row.id,"variedade",e.target.value)}
                    style={{width:"100%",padding:"6px 8px",border:"1px solid var(--t-bd-dddddd, #ddd)",borderRadius:5,fontSize:12,boxSizing:"border-box"}}/>
                </div>
                <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:10,marginBottom:8}}>
                  {[["dose100kg","Dose por 100 kg de Semente","TS"],["kitSulco","Kit Sulco (dose/ha)","Kit Sulco"]].map(([campo,rotulo,catProg])=>{
                    const editado = campoEditadoAMao(row, campo);
                    return (
                      <div key={campo}>
                        <div style={{fontSize:10,color:"var(--t-fg-888888, #888)",marginBottom:3,textTransform:"uppercase",display:"flex",alignItems:"center",gap:6,flexWrap:"wrap"}}>
                          {rotulo}
                          {editado && <span title={"Você editou este texto aqui, então ele parou de acompanhar a categoria "+catProg+" da Programação. Use 🔄 Refazer da Programação pra voltar ao automático."}
                            style={{background:"var(--t-bg-fff3e0, #fff3e0)",color:"var(--t-fg-e65100, #e65100)",borderRadius:8,padding:"1px 7px",fontSize:9,textTransform:"none",fontWeight:700}}>✏️ editado à mão</span>}
                        </div>
                        <textarea value={row[campo]||""} onChange={e=>upd(row.id,campo,e.target.value)} rows={5}
                          title={row.origemKey && !editado ? "Vem da categoria "+catProg+" da Programação. Pode editar aqui — a partir daí este texto para de acompanhar a Programação." : undefined}
                          style={{width:"100%",padding:"6px 8px",border:"1px solid "+(editado?"#ffb74d":"var(--t-bd-dddddd, #ddd)"),borderRadius:5,fontSize:12,resize:"vertical",boxSizing:"border-box",fontFamily:"system-ui",lineHeight:1.6,background:"var(--t-bg-ffffff, #fff)",color:"var(--t-fg-000000, #000)"}}/>
                      </div>
                    );
                  })}
                </div>
                <div style={{display:"flex",justifyContent:"space-between",alignItems:"center"}}>
                  <div style={{flex:1,marginRight:10}}>
                    <div style={{fontSize:10,color:"var(--t-fg-888888, #888)",marginBottom:3,textTransform:"uppercase"}}>Observações</div>
                    <input value={row.obs||""} onChange={e=>upd(row.id,"obs",e.target.value)}
                      style={{width:"100%",padding:"6px 8px",border:"1px solid var(--t-bd-dddddd, #ddd)",borderRadius:5,fontSize:12,boxSizing:"border-box"}}/>
                  </div>
                  <button onClick={()=>remover(row.id)} style={{background:"var(--t-bg-ffebee, #ffebee)",border:"none",borderRadius:5,color:"var(--t-fg-c62828, #c62828)",padding:"6px 10px",cursor:"pointer",fontSize:12,marginTop:16}}>✕ Remover</button>
                </div>
              </div>
            ))}
            <div style={{padding:"10px 14px"}}>
              <button onClick={()=>adicionar(cult)} style={{background:"none",border:"1px dashed "+(cc.accent||"#999"),color:tc(cc.accent,"fg")||"var(--t-fg-666666, #666)",borderRadius:5,padding:"5px 12px",cursor:"pointer",fontSize:12}}>+ Adicionar variedade em {cult}</button>
            </div>
          </div>
        );
      })}
      {data.length===0 && <div style={{background:"var(--t-bg-ffffff, #fff)",borderRadius:10,padding:30,textAlign:"center",color:"var(--t-fg-aaaaaa, #aaa)",boxShadow:"0 1px 4px rgba(0,0,0,0.08)"}}>Nenhum tratamento cadastrado ainda.</div>}
    </div>
  );
}

// Paleta e borda usadas em toda exportação de planilha .xlsx com visual — cabeçalho colorido,
// título mesclado, zebra. Um lugar só, pra toda exportação nova ter a mesma cara sem repetir os
// mesmos códigos de cor espalhados pelo arquivo.
const XLS_VERDE = "1A5C2E", XLS_VERDE_ESC = "0F3D1E", XLS_AMARELO = "FFF9DB";
const xlsBorda = { style:"thin", color:{rgb:"D9D9D9"} };
const xlsBordas = () => ({ top:xlsBorda, bottom:xlsBorda, left:xlsBorda, right:xlsBorda });

// ─────────────────────────────────────────────────────────────────────────────
// COMPONENTE PRINCIPAL
// ─────────────────────────────────────────────────────────────────────────────
function App() {
  // ── Safras ──
  const [safraAtiva, setSafraAtiva] = useState(() => loadLS(KEY_SAFRAS+"_ativa", ""));   // sem reserva inventada: o nome certo vem do servidor
  const [safrasArquivadas, setSafrasArquivadas] = useState(() => loadLS(KEY_SAFRAS+"_arquivo", []));

  // ── Programação ──
  const [dataVerao, setDataVeraoBruto] = useState(() => completarListasProg(splitSementesTS(renameCategoria(loadLS(KEY_PROG+"_verao", INITIAL_DATA_VERAO), "Dessecação e Pós", "Herbicidas - Dessecação e Pós"))));
  const [dataInverno, setDataInvernoBruto] = useState(() => completarListasProg(splitSementesTS(renameCategoria(loadLS(KEY_PROG+"_inverno", INITIAL_DATA_INVERNO), "Dessecação e Pós", "Herbicidas - Dessecação e Pós"))));
  // Alteração com função (d => {...}) recebe a Programação já com as listas completas — ver completarListasProg.
  const setDataVerao = React.useCallback(v => setDataVeraoBruto(prev => typeof v === "function" ? v(completarListasProg(prev)) : v), []);
  const setDataInverno = React.useCallback(v => setDataInvernoBruto(prev => typeof v === "function" ? v(completarListasProg(prev)) : v), []);

  // ── Cotação ──
  const [cotVeraoAdub, setCotVeraoAdub]   = useState(() => migrateVencPrecos(loadLS(KEY_COTACAO+"_verao_adub", {})));
  const [cotVeraoIns, setCotVeraoIns]     = useState(() => migrateVencPrecos(loadLS(KEY_COTACAO+"_verao_ins", {})));
  const [cotInvAdub, setCotInvAdub]       = useState(() => migrateVencPrecos(loadLS(KEY_COTACAO+"_inv_adub", {})));
  const [cotInvIns, setCotInvIns]         = useState(() => migrateVencPrecos(loadLS(KEY_COTACAO+"_inv_ins", {})));
  const [cotVeraoSem, setCotVeraoSem]     = useState(() => migrateVencPrecos(loadLS(KEY_COTACAO+"_verao_sem", {})));
  const [cotInvSem, setCotInvSem]         = useState(() => migrateVencPrecos(loadLS(KEY_COTACAO+"_inv_sem", {})));
  const [cotVencLabels, setCotVencLabels] = useState(() => loadLS(KEY_COTACAO+"_venc_labels", {}));
  const [cotVencAtivos, setCotVencAtivos] = useState(() => loadLS(KEY_COTACAO+"_venc_ativos", {}));
  const [sementesFornecedores, setSementesFornecedores] = useState(() => migrateFornecedores(loadLS(KEY_COTACAO+"_sem_fornecedores", [])));
  const [fornecedoresAdub, setFornecedoresAdub] = useState(() => migrateFornecedores(loadLS(KEY_COTACAO+"_forn_adub", FORN_ADUBACAO_INICIAL)));
  const [fornecedoresIns, setFornecedoresIns]   = useState(() => migrateFornecedores(loadLS(KEY_COTACAO+"_forn_ins", FORN_INSUMOS_INICIAL)));
  const [newSemFornecedor, setNewSemFornecedor] = useState("");

  // ── Cotação Adubação: lista de produtos editável manualmente (desacoplada da Programação) ──
  const [cotAdubProdVerao, setCotAdubProdVerao] = useState(() => loadLS(KEY_COTACAO+"_produtos_verao_adub", null) || derivarAdubacao(dataVerao));
  const [cotAdubProdInv, setCotAdubProdInv]     = useState(() => loadLS(KEY_COTACAO+"_produtos_inv_adub", null) || derivarAdubacao(dataInverno));
  const [addingAdubo, setAddingAdubo]     = useState(false);
  const [newAdubo, setNewAdubo]           = useState({nome:"",unidade:"TN",qtd_total:"",preco_ref:""});

  // ── Cotação Sementes: lista de produtos editável manualmente (desacoplada da Programação) ──
  const [cotSemProdVerao, setCotSemProdVerao] = useState(() => loadLS(KEY_COTACAO+"_produtos_verao_sem", null) || derivarSementes(dataVerao));
  const [cotSemProdInv, setCotSemProdInv]     = useState(() => loadLS(KEY_COTACAO+"_produtos_inv_sem", null) || derivarSementes(dataInverno));
  const [addingSemente, setAddingSemente] = useState(false);
  const [newSemente, setNewSemente]       = useState({nome:"",unidade:"bag",qtd_total:"",preco_ref:""});

  // ── Cotação Insumos/Defensivos: lista de produtos editável manualmente (mesmo fluxo de Adubação/Sementes) ──
  const [cotInsumoProdVerao, setCotInsumoProdVerao] = useState(() => loadLS(KEY_COTACAO+"_produtos_verao_ins", null) || derivarProdutos(dataVerao, true));
  const [cotInsumoProdInv, setCotInsumoProdInv]     = useState(() => loadLS(KEY_COTACAO+"_produtos_inv_ins", null) || derivarProdutos(dataInverno, true));
  const [addingInsumo, setAddingInsumo]   = useState(false);
  const [newInsumo, setNewInsumo]         = useState({nome:"",unidade:"L",qtd_total:"",preco_ref:"",categoria:CATEGORIAS_INSUMOS[0],ingrediente_ativo:""});

  // ── Compras (histórico de compras fechadas na Cotação) ──
  const [comprasRecords, setComprasRecords] = useState(() => loadLS(KEY_COMPRAS, []));
  const [comprasProgLancadas, setComprasProgLancadas] = useState(() => loadLS(KEY_COMPRAS_PROG, []));
  const [addingCompra, setAddingCompra]     = useState(false);
  const [custoCompraMsg, setCustoCompraMsg] = useState(null);
  const [newCompra, setNewCompra] = useState({safra:"",produto:"",categoria:"Adubação",unidade:"TN",quantidade:"",precoUnitario:"",fornecedor:"",data:"",obs:"",tratamento:""});
  const [comprasSafraSel, setComprasSafraSel] = useState(null);
  const [comprasCatSel, setComprasCatSel]     = useState(null);
  const [comprasModoNav, setComprasModoNav]   = useState("categoria"); // "categoria" | "revenda"
  const [comprasRevendaSel, setComprasRevendaSel] = useState(null);
  // Modo "por vencimento": mês escolhido ("2027-04"), "pago" (à vista) ou "sem" (sem vencimento).
  const [comprasVencSel, setComprasVencSel] = useState(null);
  const [novaPastaNome, setNovaPastaNome]     = useState("");

  // ── UI ──
  // ── Acesso (dono vs. equipe) ──
  const [appRole, setAppRole]             = useState(() => loadRole());
  const [roleLoginPass, setRoleLoginPass] = useState("");
  const [roleLoginError, setRoleLoginError] = useState("");

  const [appView, setAppView]             = useState(() => loadRole()==="equipe" ? "pecas" : "dashboard");
  // Tema da tela: "escuro" (padrão desde 2027) ou "claro" (o visual antigo). Fica no aparelho.
  // O index.html já aplica antes do app carregar, pra não piscar claro.
  const [tema, setTema] = useState(() => { try { return localStorage.getItem("gcagro_tema") || "escuro"; } catch { return "escuro"; } });
  useEffect(() => { try { localStorage.setItem("gcagro_tema", tema); } catch {} document.documentElement.setAttribute("data-tema", tema); }, [tema]);
  const trocarTema = () => { const novo = tema === "escuro" ? "claro" : "escuro"; document.documentElement.setAttribute("data-tema", novo); setTema(novo); };
  // Impressão / PDF do navegador sai sempre no visual claro: troca pro claro antes de imprimir e
  // volta depois. flushSync faz a tela redesenhar antes do navegador montar a página.
  useEffect(() => {
    let voltar = false;
    const antes = () => {
      if (document.documentElement.getAttribute("data-tema") !== "escuro") return;
      voltar = true; document.documentElement.setAttribute("data-tema", "claro");
      try { ReactDOM.flushSync(() => setTema("claro")); } catch (e) { setTema("claro"); }
    };
    const depois = () => { if (!voltar) return; voltar = false; document.documentElement.setAttribute("data-tema", "escuro"); setTema("escuro"); };
    window.addEventListener("beforeprint", antes); window.addEventListener("afterprint", depois);
    return () => { window.removeEventListener("beforeprint", antes); window.removeEventListener("afterprint", depois); };
  }, []);
  const temaEscuro = tema === "escuro";
  const [sidebarOpen, setSidebarOpen]     = useState(false);
  const [activeCultureVerao, setActiveCultureVerao] = useState("Soja");
  const [activeCultureInverno, setActiveCultureInverno] = useState("Milho");
  const [expandedCats, setExpandedCats]   = useState({});
  // Cartões da Programação no celular: começam fechados, mostrando só a linha de resumo. Abrir um
  // produto (toque) revela os campos editáveis. Sem isso a lista de uma categoria virava uma
  // rolagem enorme, com um cartão de meia tela por produto.
  const [expandedProds, setExpandedProds] = useState({});
  function toggleProd(chave) { setExpandedProds(e=>({...e,[chave]:!e[chave]})); }
  // No celular dá pra ver a Programação de dois jeitos, e a escolha fica guardada: "cartoes"
  // (resumo por produto, sem rolar pro lado) ou "tabela" (as mesmas colunas do computador, com
  // rolagem lateral e a coluna Produto fixa) — útil pra conferir a lavoura inteira de relance.
  const [progMobileView, setProgMobileView] = useState(() => loadLS(KEY_PROG_MOBILE_VIEW, "cartoes"));
  useEffect(() => { saveLS(KEY_PROG_MOBILE_VIEW, progMobileView); }, [progMobileView]);
  const [editingCell, setEditingCell]     = useState(null);
  // Sincroniza a rolagem horizontal entre as tabelas de todas as categorias da Programação —
  // como cada categoria tem colunas diferentes, rolar uma pra ver Revenda/Venc. rolava só
  // aquela, deixando as colunas desencontradas entre categorias quando cada uma parava numa
  // posição diferente. Rolando uma, todas acompanham.
  const progScrollRefs = useRef({});
  function syncProgScroll(catIdx, scrollLeft) {
    Object.entries(progScrollRefs.current).forEach(([idx, el]) => {
      if (el && Number(idx)!==catIdx && el.scrollLeft!==scrollLeft) el.scrollLeft = scrollLeft;
    });
  }
  // Tamanho da tela. Celular em pé (estreito) troca a tabela da Programação por cartões; deitado,
  // a partir de PROG_LANDSCAPE_MIN de largura, volta a tabela inteira igual à do computador — é
  // como se lê a programação rodando lavoura, virando o aparelho de lado.
  const medirTela = () => ({ w: window.innerWidth, h: window.innerHeight });
  const [tela, setTela] = useState(() => typeof window!=="undefined" ? medirTela() : {w:1200,h:800});
  useEffect(() => {
    // orientationchange dispara antes de o navegador atualizar as medidas; relê depois de um tico.
    const onResize = () => { setTela(medirTela()); setTimeout(()=>setTela(medirTela()), 300); };
    window.addEventListener("resize", onResize);
    window.addEventListener("orientationchange", onResize);
    return () => { window.removeEventListener("resize", onResize); window.removeEventListener("orientationchange", onResize); };
  }, []);
  const telaDeitada = tela.w > tela.h;
  // Celular deitado: mostra a tabela inteira (com rolagem lateral e o Produto fixo), que é como se
  // lê a programação rodando lavoura. Em pé é que entra o modo cartão / alternador.
  const paisagemCompacta = telaDeitada && tela.w >= PROG_LANDSCAPE_MIN && tela.w < PROG_MOBILE_BP;
  const isMobile = tela.w < PROG_MOBILE_BP && !paisagemCompacta;
  const [editingOp, setEditingOp]         = useState(null);
  const [addingTo, setAddingTo]           = useState(null);
  const [editingArea, setEditingArea]     = useState(false);
  const [editingKgSemente, setEditingKgSemente] = useState(false);
  const [showImportModal, setShowImportModal] = useState(false);
  const [newProd, setNewProd]             = useState({produto:"",dose:"",kgHa:"",area:"",fase:"",obs:"",preco_unit:"",ingrediente_ativo:"",revenda:"",vencimento:""});
  const [cotScreen, setCotScreen]         = useState("login");
  const [cotRole, setCotRole]             = useState(null);
  const [cotContext, setCotContext]        = useState(null); // {safra, tipo}
  const [loginInput, setLoginInput]       = useState("");
  const [loginError, setLoginError]       = useState("");
  const [myPrices, setMyPrices]           = useState({});
  const [cotSaved, setCotSaved]           = useState(false);
  const [adminTab, setAdminTab]           = useState("merit");
  const [filterCat, setFilterCat]         = useState("Todas");
  const [fornCatFilter, setFornCatFilter] = useState("Todas");
  const [fornecedoresTab, setFornecedoresTab] = useState("adub");
  const [fornecedoresSafra, setFornecedoresSafra] = useState("verao"); // pra qual cotação (Verão/Inverno) o link de convite do WhatsApp aponta
  const [showSafrasModal, setShowSafrasModal] = useState(false);
  const [novaSafraNome, setNovaSafraNome] = useState("");
  const [editingSafraNome, setEditingSafraNome] = useState(false);
  const [viewingSafraIdx, setViewingSafraIdx] = useState(null);
  const [expandedArqCulturas, setExpandedArqCulturas] = useState({});
  const [safraDetailTab, setSafraDetailTab] = useState("prog_verao");
  const [showFecharCotModal, setShowFecharCotModal] = useState(false);
  const [fecharDecisions, setFecharDecisions] = useState(null);
  const [pedidoCompra, setPedidoCompra] = useState(null);
  const [gerarCotMsg, setGerarCotMsg] = useState(null);

  // ── Planejamento de Campo ──
  const [planVerao, setPlanVerao]         = useState(() => loadLS(KEY_PLANEJAMENTO+"_verao", PLAN_VERAO_INICIAL));
  const [planSafrinha, setPlanSafrinha]   = useState(() => loadLS(KEY_PLANEJAMENTO+"_safrinha", PLAN_SAFRINHA_INICIAL));
  // O Plano de Campo alimenta o Dashboard e os Resumos (areaResumoCultura), mas NÃO muda a área da
  // Programação: a lista de compras só é feita com as áreas fechadas, e um ajuste no Plano depois
  // não pode mexer nas quantidades sem você ver (na Programação aparece "Usar área do Plano").
  // Aqui só: cultura com lote no Plano fica ativa (criada vazia se não existir) e marcada "noPlano".
  const areasPlanoVerao = useMemo(() => areasPorCulturaDoPlano(planVerao), [planVerao]);
  const areasPlanoInverno = useMemo(() => areasPorCulturaDoPlano(planSafrinha), [planSafrinha]);
  // Só age quando o Plano MUDA nesta sessão (um lote passa a ser daquela cultura). Antes agia a
  // cada abertura: cultura apagada (ou desativada) que ainda tinha lote no Plano voltava sozinha.
  const areasPlanoAntes = useRef({ verao: null, inverno: null });
  useEffect(() => {
    [[areasPlanoVerao, dataVerao, setDataVerao, "verao"], [areasPlanoInverno, dataInverno, setDataInverno, "inverno"]].forEach(([areas, dados, setDados, temp]) => {
      if (!dados) return;
      const antes = areasPlanoAntes.current[temp];
      areasPlanoAntes.current[temp] = areas;
      if (antes == null) return;   // abertura do app: não recria nem reativa nada
      const marcar = Object.keys(areas).filter(nome => areas[nome] > 0 && Math.abs(areas[nome] - (antes[nome]||0)) > 0.001
        && (!dados[nome] || dados[nome].ativo === false || !dados[nome].noPlano));
      if (!marcar.length) return;
      setDados(d => {
        const nd = { ...d };
        const verao = setDados === setDataVerao;
        const qtdProdutos = c => ((c && c.categories)||[]).reduce((s,cat)=>s+((cat&&cat.products)||[]).length,0);
        marcar.forEach(nome => {
          // Cultura que volta pra safra sem nenhum produto: já entra com os da safra anterior.
          if (!qtdProdutos(nd[nome])) {
            const ant = culturaDaSafraAnterior(nome, safrasArquivadas, verao);
            if (ant) {
              const atual = nd[nome] || {};
              nd[nome] = { ...ant.cultura, area: Number(atual.area)||0, ativo: true, noPlano: true, daSafraAnterior: ant.safra };
              return;
            }
          }
          if (nd[nome]) { nd[nome] = { ...nd[nome], ativo: true, noPlano: true }; return; }
          const modelo = Object.values(nd).find(c => c && Array.isArray(c.categories)) || { categories: [] };
          nd[nome] = { area: 0, ativo: true, noPlano: true, op_costs: Object.fromEntries(Object.keys(modelo.op_costs||{}).map(k => [k, 0])),
            categories: (modelo.categories||[]).map(cat => ({ name: cat.name, products: [] })) };
        });
        return nd;
      });
    });
  }, [areasPlanoVerao, areasPlanoInverno, dataVerao, dataInverno, safrasArquivadas]);
  const [planObsVerao, setPlanObsVerao]       = useState(() => loadLS(KEY_PLANEJAMENTO+"_obs_verao", ""));
  const [planObsSafrinha, setPlanObsSafrinha] = useState(() => loadLS(KEY_PLANEJAMENTO+"_obs_safrinha", ""));
  const [planObsVerao2, setPlanObsVerao2]       = useState(() => loadLS(KEY_PLANEJAMENTO+"_obs_verao2", ""));
  const [planObsSafrinha2, setPlanObsSafrinha2] = useState(() => loadLS(KEY_PLANEJAMENTO+"_obs_safrinha2", ""));
  const [tsVerao, setTsVerao]           = useState(() => loadLS(KEY_PLANEJAMENTO+"_ts_verao", TS_VERAO_INICIAL));
  const [tsSafrinha, setTsSafrinha]     = useState(() => loadLS(KEY_PLANEJAMENTO+"_ts_safrinha", TS_SAFRINHA_INICIAL));

  // ── Colheita ──
  const [colheitaRecords, setColheitaRecords]     = useState(() => loadLS(KEY_COLHEITA, []));
  const [editingRecordCell, setEditingRecordCell] = useState(null); // "module|id|field"
  const [importMsg, setImportMsg]         = useState(null); // {modulo, texto}
  const [backupMsg, setBackupMsg]         = useState(null); // {ok, texto}
  // ── Rede de proteção contra operação em massa feita por engano ──
  // A sincronização é instantânea: um "limpar" ou "substituir" clicado sem querer se espalha pra
  // todos os aparelhos na hora. Antes de cada operação dessas, guarda as fatias que ela vai mexer.
  const [snapshots, setSnapshots] = useState(() => loadLS(KEY_SNAPSHOTS, []));
  useEffect(() => { saveLS(KEY_SNAPSHOTS, snapshots); }, [snapshots]);
  const [ultimoDownloadBackup, setUltimoDownloadBackup] = useState(() => loadLS(KEY_ULTIMO_DOWNLOAD, null));
  useEffect(() => { saveLS(KEY_ULTIMO_DOWNLOAD, ultimoDownloadBackup); }, [ultimoDownloadBackup]);
  function salvarSnapshot(descricao, fatias) {
    setSnapshots(s => [{ id:newId(), quando:new Date().toISOString(), descricao,
      fatias: JSON.parse(JSON.stringify(fatias)) }, ...s].slice(0, MAX_SNAPSHOTS));
  }
  function restaurarSnapshot(id) {
    const snap = snapshots.find(s => s.id === id);
    if (!snap) return;
    const f = snap.fatias || {};
    // Restaurar Compras troca a lista INTEIRA pela da cópia: tudo o que foi lançado depois da
    // cópia some — e some em todos os aparelhos, porque a lista é sincronizada. Isso precisa
    // estar escrito no aviso com o número de compras que vão sumir, não "o resto fica como está".
    let avisoCompras = "";
    if (f.compras) {
      const naCopia = new Set((Array.isArray(f.compras) ? f.compras : Object.values(f.compras)).map(r => r && r.id));
      const vaoSumir = comprasRecords.filter(r => !naCopia.has(r.id)).length;
      if (vaoSumir) avisoCompras = `\n\n⚠ ATENÇÃO: a lista inteira de Compras volta a como estava em ${new Date(snap.quando).toLocaleString("pt-BR")}. ${vaoSumir} compra(s) lançada(s) depois disso vão SUMIR, em todos os aparelhos.\nPra trazer de volta só o que sumiu, sem apagar nada, use "Recuperar compras que sumiram".`;
    }
    if (!window.confirm(`Voltar ao estado de antes de "${snap.descricao}"?\n\nSó o que aquela operação mexeu é restaurado; o resto do app fica como está.${avisoCompras}`)) return;
    if (f.prog_verao) setDataVerao(f.prog_verao);
    if (f.prog_inv) setDataInverno(f.prog_inv);
    if (f.compras) { liberarApagarCompras(); setComprasRecords(f.compras); }
    if (f.ts_verao) setTsVerao(f.ts_verao);
    if (f.ts_safrinha) setTsSafrinha(f.ts_safrinha);
    if (f.cot) {
      const ctx = f.cot.ctx;
      if (f.cot.produtos) setProdutosCtx(ctx, f.cot.produtos);
      if (f.cot.dados) setCotData(ctx, f.cot.dados);
    }
    setBackupMsg({ ok:true, texto:`✓ Restaurado o estado de antes de "${snap.descricao}".` });
    setTimeout(()=>setBackupMsg(null), 6000);
  }
  // Recuperar compras que sumiram: junta os pontos de retorno deste aparelho e as cópias
  // automáticas do servidor (que antes eram gravadas mas não tinham como ser lidas), e mostra só
  // as compras que existiam lá e não existem mais aqui. Recuperar só ACRESCENTA à lista atual.
  const [recuperacao, setRecuperacao] = useState(null);
  // Arquivo de backup baixado (.json) como mais uma fonte pra recuperar compras — só lê as compras
  // dele, não restaura nada do resto.
  const [arquivosRecuperacao, setArquivosRecuperacao] = useState([]);
  function lerBackupPraRecuperar(e) {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = ev => {
      try {
        const b = JSON.parse(ev.target.result);
        if (!b || !b.comprasRecords) { window.alert("Esse arquivo não tem lista de compras."); return; }
        setArquivosRecuperacao(a => [...a, { rotulo:`Arquivo ${file.name}`, quando: b.dataExportacao||"", compras: b.comprasRecords, tipo:"local" }]);
        setRecuperacao(null);
        window.alert(`Arquivo lido: ${(Array.isArray(b.comprasRecords)?b.comprasRecords:Object.values(b.comprasRecords)).length} compra(s). Agora clique em "Procurar compras sumidas".`);
      } catch (err) { window.alert("Não consegui ler o arquivo: " + err.message); }
    };
    reader.readAsText(file);
    e.target.value = "";
  }
  async function procurarComprasSumidas() {
    setRecuperacao({ carregando:true });
    const fontes = [];
    snapshots.forEach(s => {
      if (s.fatias && s.fatias.compras) fontes.push({ rotulo:`Ponto de retorno — ${s.descricao}`, quando:s.quando, compras:s.fatias.compras, tipo:"local" });
    });
    let erroServidor = "";
    if (fbDb) {
      try {
        const snap = await fbDb.ref("gcagro/backups").once("value");
        Object.entries(snap.val()||{}).forEach(([data, payload]) => {
          if (payload && payload.comprasRecords) fontes.push({ rotulo:`Cópia do servidor de ${data.split("-").reverse().join("/")}`,
            quando: payload.gravadoEm || data, compras: payload.comprasRecords, tipo:"servidor" });
        });
      } catch (e) { erroServidor = "Não consegui ler as cópias do servidor: " + e.message; }
    }
    if (fbDb) {
      try {
        // Lista que ficou no lugar antigo das compras (é onde janela com código velho grava).
        const antigo = await fbDb.ref(PATH_COMPRAS_ANTIGO).once("value");
        if (antigo.exists()) fontes.push({ rotulo:"Lista no lugar antigo do servidor", quando:"", compras:antigo.val(), tipo:"servidor" });
        // Cópias mandadas pela página de recuperação (lista guardada em cada navegador/celular).
        const enviadas = await fbDb.ref("gcagro/recuperacao").once("value");
        Object.entries(enviadas.val()||{}).forEach(([k, v]) => {
          if (v && v.compras) fontes.push({ rotulo:`Cópia guardada em ${v.aparelho||"outro aparelho"} (enviada ${new Date(v.enviadoEm||0).toLocaleString("pt-BR")})`,
            quando: v.enviadoEm||"", compras: v.compras, tipo:"servidor" });
          (v && v.pontos || []).forEach(pt => { if (pt && pt.compras) fontes.push({ rotulo:`Ponto de retorno em ${v.aparelho||"outro aparelho"} — ${pt.descricao||""}`, quando: pt.quando||"", compras: pt.compras, tipo:"servidor" }); });
        });
      } catch (e) { erroServidor = erroServidor || ("Não consegui ler as cópias do servidor: " + e.message); }
    }
    (arquivosRecuperacao||[]).forEach(f => fontes.push(f));
    const itens = comprasSumidas(comprasRecords, fontes);
    setRecuperacao({ carregando:false, itens, marcados:new Set(itens.map(i=>i.chave)), erroServidor,
      fontesLocais: fontes.filter(f=>f.tipo==="local").length, fontesServidor: fontes.filter(f=>f.tipo==="servidor").length });
  }
  // Compras gravadas com um nome de safra que não é o atual nem o de uma safra já encerrada
  // (arquivada). Aconteceu com compras lançadas antes de a safra ser renomeada, ou recuperadas de
  // um ponto de retorno antigo: são desta safra, mas com o rótulo velho, e não apareciam na tela.
  // Roda uma vez só (marca no servidor e no aparelho). Lê compras, safra atual e arquivo direto
  // do servidor pra não trabalhar em cima de dado velho do aparelho antes da sincronização.
  useEffect(() => {
    const marcaLocal = "gcagro_migracao_" + MARCA_MIGRACAO_COMPRAS;
    try { if (localStorage.getItem(marcaLocal)) return; } catch(e) {}
    let cancelado = false;
    const aplicar = (compras, ativa, arquivadas) => {
      if (cancelado || !ativa) return null;
      const { lista, movidas } = migrarComprasParaSafraAtual(compras, ativa, arquivadas);
      if (movidas) {
        salvarSnapshot(`Corrigir safra de ${movidas} compra(s) para "${ativa}"`, { compras: compras });
        setComprasRecords(lista);
      }
      try { localStorage.setItem(marcaLocal, "1"); } catch(e) {}
      return lista;
    };
    if (!fbDb) { aplicar(comprasRecords, safraAtiva, safrasArquivadas); return; }
    const ler = p => fbDb.ref(p).once("value").then(sn => sn.exists() ? sn.val() : null);
    ler("gcagro/migracoes/" + MARCA_MIGRACAO_COMPRAS).then(feita => {
      if (feita) { try { localStorage.setItem(marcaLocal, "1"); } catch(e) {} return; }
      return Promise.all([ler(PATH_COMPRAS), ler("gcagro/safras/ativa"), ler("gcagro/safras/arquivo")])
        .then(([compras, ativa, arq]) => {
          if (compras == null) return;   // servidor ainda sem compras: não marca, tenta de novo depois
          const lista = aplicar(compras, ativa || safraAtiva, arq || []);
          if (!lista) return;
          return fbDb.ref(PATH_COMPRAS).set(lista)
            .then(() => fbDb.ref("gcagro/migracoes/" + MARCA_MIGRACAO_COMPRAS).set(new Date().toISOString()));
        });
    }).catch(err => console.error("Correção de safra das compras falhou:", err));
    return () => { cancelado = true; };
    // eslint-disable-next-line
  }, []);
  useEffect(() => {
    if (!safraAtiva) return;
    const encerradas = (safrasArquivadas||[]).map(a => a && a.nome).filter(Boolean);
    const { movidas, removidas } = acertarSafraDasCompras(comprasRecords, safraAtiva, encerradas);
    if (!movidas && !removidas) return;
    // Sem ponto de retorno aqui de propósito: só tira cópia repetida, e cada ponto ocuparia uma das
    // 12 vagas — empurrando pra fora pontos antigos que podem ser a única cópia de compras sumidas.
    if (removidas) liberarApagarCompras();
    setComprasRecords(rs => acertarSafraDasCompras(rs, safraAtiva, encerradas).lista);
    // eslint-disable-next-line
  }, [comprasRecords, safraAtiva, safrasArquivadas]);
  // Limpeza pedida em 09/12/2026: Efficon (Terrena) foi cancelado — saem os 3 lançamentos — e
  // 10 compras de abril/2027 estavam lançadas em dobro (Off Road, Heavy, Teburaz, Pontual,
  // Looked, Brilhante, Paxeo, Terrador, Dotte, Parrudo): sai a cópia, fica o lançamento original.
  // Por id, pra não pegar nada além disso. Guarda um ponto de retorno antes (uma vez por aparelho).
  useEffect(() => {
    const IDS = new Set([
      "mvohvm75ii8rp1","mvvgviggox2c8u","mxgek5iqcu4iwp",   // Efficon (cancelado)
      "mxgek5ins98pgu","mxgek5iqyhh9hi","mxgek5iqhdlrav","mxgek5iqmfezv8","mxgek5iqp4rsak",
      "mxgek5iqzjj226","mxgek5iqnvv1rb","mxgek5iqrfvyk6","mxgek5iqqvfqfa","mxgek5jljr8v6o",   // cópias
    ]);
    const sair = comprasRecords.filter(r => r && IDS.has(r.id));
    if (!sair.length) return;
    try {
      if (!localStorage.getItem("gcagro_limpeza_compras_0912")) {
        salvarSnapshot(`Antes de tirar o Efficon cancelado e as compras repetidas (${sair.length} lançamento(s))`, { compras: comprasRecords });
        localStorage.setItem("gcagro_limpeza_compras_0912", "1");
      }
    } catch(e) {}
    liberarApagarCompras();
    setComprasRecords(rs => rs.filter(r => !(r && IDS.has(r.id))));
    // eslint-disable-next-line
  }, [comprasRecords]);
  // Vencimentos que o Wagner passou (09/12/2026) pra compras da safra atual que estavam sem:
  // Arqueiro e Fipronil 800 pagam em 30/04/2027; o 702X veio de bonificação. Só preenche quando o
  // vencimento está VAZIO — nunca troca um que já foi digitado — e volta a preencher se um
  // "Relançar da Programação" refizer o lançamento sem vencimento.
  useEffect(() => {
    if (!safraAtiva) return;
    // Vale pra safra atual e pra qualquer pasta da safra 26/27 (o rótulo pode estar escrito
    // diferente), e pra vencimento vazio OU que não dá pra ler como data ("-", "30/4", ...).
    const vencimentoFixo = r => {
      if (!r || !(r.safra === safraAtiva || /26\s*\/\s*27/.test(String(r.safra||"")))) return null;
      if (r.origemProg || chaveVencimentoCompra(r) !== "sem") return null;   // o da Programação se corrige lá
      const nome = String(r.produto||"");
      if (/arqueiro/i.test(nome) || /fipronil/i.test(nome)) return "30/04/2027";
      if (/702\s*x/i.test(nome)) return "Bonificação";
      return null;
    };
    // Arqueiro foi comprado na Protec e o Fipronil na Terrena: preenche a revenda só quando está
    // vazia, com a mesma grafia que as outras compras dessa revenda já usam (pra cair no mesmo
    // cartão em "Por revenda").
    const revendasUsadas = comprasRecords.flatMap(r => revendasDoFornecedor(r && r.fornecedor));
    const grafia = (padrao, nome) => revendasUsadas.find(f => padrao.test(f)) || nome;
    const fornecedorFixo = r => {
      if (!r || r.origemProg || String(r.fornecedor||"").trim()) return null;
      if (!(r.safra === safraAtiva || /26\s*\/\s*27/.test(String(r.safra||"")))) return null;
      const nome = String(r.produto||"");
      if (/arqueiro/i.test(nome)) return grafia(/^protec$/i, "Protec");
      if (/fipronil/i.test(nome)) return grafia(/^terrena$/i, "Terrena");
      return null;
    };
    if (!comprasRecords.some(r => vencimentoFixo(r) || fornecedorFixo(r))) return;
    setComprasRecords(rs => rs.map(r => {
      const v = vencimentoFixo(r), f = fornecedorFixo(r);
      return (v || f) ? { ...r, ...(v ? { obs:v } : {}), ...(f ? { fornecedor:f } : {}) } : r;
    }));
    // eslint-disable-next-line
  }, [comprasRecords, safraAtiva]);
  const comprasComSafraErrada = useMemo(() => {
    const encerradas = new Set((safrasArquivadas||[]).map(a => a && a.nome).filter(Boolean));
    // Cópia de compra que já está na safra atual (mesmo produto, categoria, quantidade e valor)
    // não conta: fica só guardada, sem aviso nenhum — a compra já aparece na pasta da safra.
    const naAtual = new Set(comprasRecords.filter(r=>r.safra===safraAtiva).map(compraConteudoSemSafra));
    const porRotulo = new Map();
    comprasRecords.forEach(r => {
      if (r.safra===safraAtiva || encerradas.has(r.safra) || naAtual.has(compraConteudoSemSafra(r))) return;
      const k = r.safra || "";
      if (!porRotulo.has(k)) porRotulo.set(k, []);
      porRotulo.get(k).push(r);
    });
    return [...porRotulo.entries()].map(([rotulo, recs]) => ({ rotulo, recs,
      total: recs.reduce((t,r)=>t+(Number(r.valorTotal)||0),0) }));
  }, [comprasRecords, safraAtiva, safrasArquivadas]);
  // Corrige só o rótulo da safra dessas compras — não mexe na Programação nem em nenhum valor.
  // A que já existe igual na safra atual (mesmo produto, categoria, quantidade e valor) fica
  // guardada com o rótulo antigo, fora da vista, pra não contar duas vezes; nada é apagado.
  function corrigirSafraDasCompras(rotulo) {
    const iguaisNaAtual = rs => new Set(rs.filter(r=>r.safra===safraAtiva).map(compraConteudoSemSafra));
    const ja = iguaisNaAtual(comprasRecords);
    const recs = comprasRecords.filter(r => (r.safra||"")===rotulo && !ja.has(compraConteudoSemSafra(r)));
    const msg = [`${recs.length} compra(s) estão gravadas como "${rotulo||"(sem safra)"}" e não aparecem na safra atual.`,
      ``, `Passar para "${safraAtiva}"?`, ``,
      `Só muda o nome da safra gravado na compra — a Programação e os valores não são tocados. Fica um ponto de retorno salvo antes.`].join("\n");
    if (!window.confirm(msg)) return;
    salvarSnapshot(`Corrigir safra de ${recs.length} compra(s) ("${rotulo}" → "${safraAtiva}")`, { compras: comprasRecords });
    setComprasRecords(rs => {
      const jaAgora = iguaisNaAtual(rs);
      return rs.map(r => (r.safra||"")===rotulo && !jaAgora.has(compraConteudoSemSafra(r)) ? { ...r, safra:safraAtiva } : r);
    });
  }
  // ── Relatório para os sócios (PDF) ──
  // Junta num PDF só o que o app já sabe da safra atual: áreas e custos (Programação), compras e
  // calendário de pagamentos, lavoura (Plano de Campo e chuva) e resultado (colheita, vendas e
  // operações financeiras). Tudo calculado na hora, com os mesmos números das telas; seção sem
  // dado nenhum não entra.
  function gerarRelatorioSocios() {
    const jsPDF = window.jspdf && window.jspdf.jsPDF;
    if (!jsPDF) { alert("Não consegui carregar a biblioteca de PDF. Verifique sua internet e recarregue a página."); return; }
    const hoje = new Date();
    const VERDE = [26,92,46], VERDE_ESC = [13,61,30], CINZA = [102,102,102], CLARO = [243,247,243];
    const num = v => Number(v) || 0;
    // "Safra 26/27", "SAFRA 26/27" e "26/27" são a mesma safra
    const chaveSafra = s => normalizarNome(String(s||"")).replace(/\bsafra\b/g,"").replace(/\s+/g," ").trim();
    const daSafra = r => chaveSafra(r.safra) === chaveSafra(safraAtiva);
    const pct = (a, b) => b > 0 ? fmtN(a / b * 100, 1) + "%" : "-";

    // ---------- números ----------
    // Cultura zerada (sem área e sem insumo — ex.: inverno ainda não plantado) não entra.
    const culturasDa = summary => {
      const ativas = summary.filter(c => c.ativo);
      // Só cultura com insumo já comprado: área planejada sem compra nenhuma (ex.: inverno ainda
      // não começado) não é informação concreta de custo.
      return (ativas.length ? ativas : summary).filter(c => num(c.insumos) > 0);
    };
    const temporadas = [["Verão", culturasDa(summaryVerao)], ["Inverno", culturasDa(summaryInverno)]]
      .filter(([, cs]) => cs.length);
    // "Área plantada" = lotes do Plano de Campo que já têm data de plantio (até hoje), não a área
    // planejada da Programação.
    const plantado = r => { const d = parseDataBR(r && r.dataPlantio); return !!d && d <= hoje; };
    const areaTotal = [...(planVerao || []), ...(planSafrinha || [])].filter(r => r && plantado(r)).reduce((s, r) => s + num(r.area), 0);
    const insumosTotal = temporadas.reduce((s, [, cs]) => s + cs.reduce((a, c) => a + num(c.insumos), 0), 0);
    const custoTotal = temporadas.reduce((s, [, cs]) => s + cs.reduce((a, c) => a + num(c.total) * num(c.areaProg), 0), 0);

    const compras = comprasRecords.filter(r => r && r.safra === safraAtiva);
    const totalCompras = compras.reduce((s, r) => s + num(r.valorTotal), 0);
    const em90 = new Date(hoje.getTime() + 90*86400000);
    const aPagar90 = compras.reduce((s, r) => { const d = parseDataBR(r.obs); return d && d >= new Date(hoje.toDateString()) && d <= em90 ? s + num(r.valorTotal) : s; }, 0);

    const colheita = colheitaRecords.filter(daSafra);
    const sacasTotal = colheita.reduce((s, r) => s + num(r.sacas), 0);
    const vendas = vendasRecords.filter(daSafra);
    const vendasTotal = vendas.reduce((s, r) => s + num(r.qtd) * num(r.preco), 0);
    const chuva = chuvaRecords.filter(daSafra);
    const porPluv = {};
    chuva.forEach(r => { const k = r.lote || "(sem lote)"; (porPluv[k] = porPluv[k] || []).push(r); });

    // ---------- desenho ----------
    const doc = new jsPDF({ orientation:"portrait", unit:"mm", format:"a4" });
    const W = doc.internal.pageSize.getWidth(), H = doc.internal.pageSize.getHeight(), m = 12;
    let y = m;
    const novaPaginaSe = falta => { if (y + falta > H - 16) { doc.addPage(); y = m; } };
    const secao = (titulo, sub) => {
      novaPaginaSe(30);
      doc.setFillColor(...VERDE); doc.rect(m, y, W - 2*m, 8, "F");
      doc.setTextColor(255,255,255); doc.setFont("helvetica","bold"); doc.setFontSize(11.5);
      doc.text(titulo.toUpperCase(), m + 3, y + 5.6);
      y += 11;
      if (sub) { doc.setTextColor(...CINZA); doc.setFont("helvetica","italic"); doc.setFontSize(8.5); doc.text(sub, m, y); y += 4.5; }
    };
    const subtitulo = t => { novaPaginaSe(22); doc.setTextColor(...VERDE_ESC); doc.setFont("helvetica","bold"); doc.setFontSize(10); doc.text(t, m, y + 3); y += 5.5; };
    const tabela = (head0, body0, foot0, colunas0) => {
      // Relatório só com o que já tem informação: coluna inteira vazia ("-" ou em branco) não
      // entra. A 1ª coluna (o nome da linha) fica sempre.
      const vazio = v => v == null || v === "" || v === "-";
      const manter = head0.map((h, ci) => ci === 0 || body0.some(r => !vazio(r[ci])));
      const so = arr => arr.filter((_, ci) => manter[ci]);
      const head = so(head0), body = body0.map(so), foot = foot0 ? so(foot0) : null;
      const colunas = {};
      let novo = 0;
      head0.forEach((_, ci) => { if (!manter[ci]) return; if (colunas0 && colunas0[ci]) colunas[novo] = colunas0[ci]; novo++; });
      doc.autoTable({
        startY: y, margin:{ left:m, right:m }, head:[head], body, foot: foot ? [foot] : undefined, showFoot:"lastPage",
        theme:"grid",
        styles:{ font:"helvetica", fontSize:8.3, cellPadding:1.5, lineColor:[210,214,206], lineWidth:0.15, textColor:[34,34,34], valign:"middle" },
        headStyles:{ fillColor:VERDE_ESC, textColor:[255,255,255], fontStyle:"bold", halign:"center" },
        footStyles:{ fillColor:[226,238,228], textColor:VERDE_ESC, fontStyle:"bold" },
        alternateRowStyles:{ fillColor:[249,251,249] },
        columnStyles: colunas || {},
        // a linha de Total segue o alinhamento da coluna (números à direita), como as de cima
        didParseCell: d => { if (d.section === "foot" && colunas && colunas[d.column.index]) d.cell.styles.halign = colunas[d.column.index].halign; },
      });
      y = doc.lastAutoTable.finalY + 6;
    };
    const R = { halign:"right" }, C = { halign:"center" };

    // Cabeçalho
    doc.setFillColor(...VERDE_ESC); doc.rect(0, 0, W, 26, "F");
    doc.setTextColor(255,255,255); doc.setFont("helvetica","bold"); doc.setFontSize(17);
    doc.text("GC AGRO — RELATÓRIO PARA OS SÓCIOS", m, 12);
    doc.setFont("helvetica","normal"); doc.setFontSize(10);
    doc.text(`${safraAtiva} · gerado em ${hoje.toLocaleDateString("pt-BR")} às ${hoje.toLocaleTimeString("pt-BR",{hour:"2-digit",minute:"2-digit"})}`, m, 19.5);
    y = 33;

    // Resumo em quadros
    // Só os quadros que já têm número: zerado não aparece.
    const quadros = [
      [areaTotal, "Área plantada", `${fmtN(areaTotal,1)} ha`],
      [insumosTotal, "Insumos já comprados", fmt(insumosTotal)],
      [custoTotal, "Custo total da safra", fmt(custoTotal)],
      [totalCompras, "Total em Compras", fmt(totalCompras)],
      [aPagar90, "A pagar nos próximos 90 dias", fmt(aPagar90)],
      [sacasTotal, "Colhido", `${fmtN(sacasTotal,0)} sc`],
      [vendasTotal, "Vendido", fmt(vendasTotal)],
    ].filter(q => num(q[0]) > 0).map(q => [q[1], q[2]]);
    const qw = (W - 2*m - 2*4) / 3, qh = 17;
    quadros.forEach(([rot, val], i) => {
      const x = m + (i % 3) * (qw + 4), yy = y + Math.floor(i / 3) * (qh + 4);
      doc.setFillColor(...CLARO); doc.setDrawColor(210,224,212); doc.roundedRect(x, yy, qw, qh, 2, 2, "FD");
      doc.setTextColor(...CINZA); doc.setFont("helvetica","normal"); doc.setFontSize(7.8); doc.text(rot.toUpperCase(), x + 3, yy + 5.5);
      doc.setTextColor(...VERDE_ESC); doc.setFont("helvetica","bold"); doc.setFontSize(13); doc.text(val, x + 3, yy + 13);
    });
    y += Math.ceil(quadros.length / 3) * (qh + 4) + 4;
    if (custoTotal > 0) {
      doc.setTextColor(...CINZA); doc.setFont("helvetica","italic"); doc.setFontSize(7.8);
      doc.text("Custo total = insumos já comprados + custo operacional por hectare. Produto da Programação sem compra ainda não entra no custo.", m, y); y += 7;
    }

    // 1. Áreas e custos
    if (temporadas.length) {
      secao("Áreas e custos por cultura", "Da Programação: insumos comprados + custo operacional por hectare.");
      temporadas.forEach(([nome, cs]) => {
        subtitulo(`Safra ${nome}`);
        const area = cs.reduce((a, c) => a + num(c.areaProg), 0), ins = cs.reduce((a, c) => a + num(c.insumos), 0);
        const custo = cs.reduce((a, c) => a + num(c.total) * num(c.areaProg), 0);
        tabela(["Cultura","Área (ha)","Insumos","Insumos/ha","Operacional/ha","Custo/ha","Custo total"],
          cs.map(c => [c.name, fmtN(c.areaProg,1), fmt(c.insumos), num(c.areaProg) > 0 ? fmt(c.insumos / c.areaProg) : "-", fmt(c.opTotal), fmt(c.total), fmt(num(c.total) * num(c.areaProg))]),
          ["Total", fmtN(area,1), fmt(ins), area > 0 ? fmt(ins/area) : "-", "", area > 0 ? fmt(custo/area) : "-", fmt(custo)],
          { 1:R, 2:R, 3:R, 4:R, 5:R, 6:R });
        // Por categoria, separado POR CULTURA: R$/ha sobre a área daquela cultura e % dos insumos dela.
        cs.forEach(c => {
          const porCat = {};
          (c.cats || []).forEach(k => { porCat[k.name] = (porCat[k.name] || 0) + num(k.total); });
          const cats = Object.entries(porCat).filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]);
          if (!cats.length) return;
          const insC = cats.reduce((s2, [, v]) => s2 + v, 0), areaC = num(c.areaProg);
          tabela([`Categoria — ${c.name}`,"Total","R$/ha","% dos insumos"],
            cats.map(([k, v]) => [k, fmt(v), areaC > 0 ? fmt(v/areaC) : "-", pct(v, insC)]),
            ["Total", fmt(insC), areaC > 0 ? fmt(insC/areaC) : "-", "100%"], { 1:R, 2:R, 3:R });
        });
      });
    }

    // 2. Compras
    if (compras.length) {
      secao("Compras", `Lançamentos de ${safraAtiva} em Compras.`);
      const porPasta = {};
      compras.forEach(r => { const k = r.categoria || "(sem pasta)"; porPasta[k] = porPasta[k] || { n:0, v:0 }; porPasta[k].n++; porPasta[k].v += num(r.valorTotal); });
      tabela(["Pasta","Lançamentos","Total","% do total"],
        Object.entries(porPasta).sort((a, b) => b[1].v - a[1].v).map(([k, g]) => [k, String(g.n), fmt(g.v), pct(g.v, totalCompras)]),
        ["Total", String(compras.length), fmt(totalCompras), "100%"], { 1:C, 2:R, 3:R });

      const porForn = {};
      compras.forEach(r => { const k = (r.fornecedor || "").trim() || "(sem fornecedor)"; porForn[k] = (porForn[k] || 0) + num(r.valorTotal); });
      const forn = Object.entries(porForn).sort((a, b) => b[1] - a[1]);
      const principais = forn.slice(0, 15), resto = forn.slice(15).reduce((s, [, v]) => s + v, 0);
      subtitulo("Por fornecedor");
      tabela(["Fornecedor","Total","% do total"],
        [...principais.map(([k, v]) => [k, fmt(v), pct(v, totalCompras)]), ...(resto > 0 ? [[`Outros (${forn.length - 15})`, fmt(resto), pct(resto, totalCompras)]] : [])],
        null, { 1:R, 2:R });

      const porMes = {};
      compras.forEach(r => {
        const d = parseDataBR(r.obs);
        const k = d ? `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,"0")}` : /vista|pago|bonif/i.test(r.obs||"") ? "0000-pago" : "9999-sem";
        porMes[k] = porMes[k] || { n:0, v:0 }; porMes[k].n++; porMes[k].v += num(r.valorTotal);
      });
      const MESES = ["jan","fev","mar","abr","mai","jun","jul","ago","set","out","nov","dez"];
      const rotMes = k => k === "0000-pago" ? "À vista / já pago" : k === "9999-sem" ? "Sem vencimento informado" : `${MESES[+k.slice(5)-1]}/${k.slice(0,4)}`;
      subtitulo("Calendário de pagamentos (pelo vencimento)");
      tabela(["Mês","Lançamentos","Valor","% do total"],
        Object.keys(porMes).sort().map(k => [rotMes(k), String(porMes[k].n), fmt(porMes[k].v), pct(porMes[k].v, totalCompras)]),
        ["Total", String(compras.length), fmt(totalCompras), "100%"], { 1:C, 2:R, 3:R });
    }

    // 3. Lavoura
    const planos = [["Verão", planVerao], ["Inverno", planSafrinha]].map(([n, p]) => [n, (p || []).filter(r => r && (r.lote || r.cultura) && num(r.area) > 0)]).filter(([, p]) => p.length);
    if (planos.some(([, ls]) => ls.some(plantado)) || Object.keys(porPluv).length) {
      secao("Lavoura", "Do Plano de Campo e da Pluviometria.");
      // Só os lotes já plantados, com o andamento do plantio no título; temporada sem nenhum
      // lote plantado não entra.
      planos.forEach(([nome, linhas]) => {
        const feitos = linhas.filter(plantado);
        if (!feitos.length) return;
        const areaPlan = linhas.reduce((s, r) => s + num(r.area), 0), area = feitos.reduce((s, r) => s + num(r.area), 0);
        subtitulo(`Plantio ${nome}: ${fmtN(area,1)} de ${fmtN(areaPlan,1)} ha plantados (${pct(area, areaPlan)})`);
        tabela(["Lote","Cultura","Variedade","Área (ha)","Plantio","Previsão de colheita"],
          feitos.map(r => [r.lote || "", r.cultura || "", r.variedade || "", fmtN(num(r.area),1), r.dataPlantio || "-", r.previsaoColheita || "-"]),
          ["Total", "", "", fmtN(area,1), "", ""], { 3:R, 4:C, 5:C });
      });
      const pluv = Object.entries(porPluv);
      if (pluv.length) {
        subtitulo("Chuva acumulada");
        tabela(["Pluviômetro","Total (mm)","Dias com chuva","Maior chuva (mm)","Última chuva"],
          pluv.sort((a, b) => a[0].localeCompare(b[0])).map(([k, rs]) => {
            const datas = rs.map(r => parseDataBR(r.data)).filter(Boolean).sort((a, b) => b - a);
            return [k, fmtN(rs.reduce((s, r) => s + num(r.mm), 0),1), String(rs.length), fmtN(Math.max(...rs.map(r => num(r.mm))),1), datas[0] ? datas[0].toLocaleDateString("pt-BR") : "-"];
          }), null, { 1:R, 2:C, 3:R, 4:C });
      }
    }

    // 4. Resultado
    const ops = (financeiroRecords || []).filter(Boolean);
    if (colheita.length || vendas.length || ops.length) {
      secao("Resultado", "Colheita, vendas e operações financeiras.");
      if (colheita.length) {
        const porCult = {};
        colheita.forEach(r => { const k = r.cultura || "(sem cultura)"; porCult[k] = porCult[k] || { a:0, s:0 }; porCult[k].a += num(r.areaHa); porCult[k].s += num(r.sacas); });
        subtitulo("Colheita");
        tabela(["Cultura","Área colhida (ha)","Sacas","Produtividade (sc/ha)"],
          Object.entries(porCult).map(([k, g]) => [k, fmtN(g.a,1), fmtN(g.s,0), g.a > 0 ? fmtN(g.s / g.a,1) : "-"]), null, { 1:R, 2:R, 3:R });
      }
      if (vendas.length) {
        const porCult = {};
        vendas.forEach(r => { const k = `${r.cultura || "-"}|${r.unidade || ""}`; porCult[k] = porCult[k] || { q:0, v:0 }; porCult[k].q += num(r.qtd); porCult[k].v += num(r.qtd) * num(r.preco); });
        subtitulo("Vendas");
        tabela(["Cultura","Quantidade","Valor","Preço médio"],
          Object.entries(porCult).map(([k, g]) => { const [c, u] = k.split("|"); return [c, `${fmtN(g.q,0)} ${u}`, fmt(g.v), g.q > 0 ? `${fmt(g.v / g.q)}/${u}` : "-"]; }),
          ["Total", "", fmt(vendasTotal), ""], { 1:R, 2:R, 3:R });
      }
      if (ops.length) {
        const resultadoDe = o => (o.resultado !== "" && o.resultado != null && !isNaN(Number(o.resultado))) ? Number(o.resultado) : (num(o.precoSaida) ? calcResultadoOperacao(o) : null);
        const fechadas = ops.map(resultadoDe).filter(v => v != null);
        subtitulo("Operações financeiras");
        tabela(["Tipo","Ativo","Quantidade","Preço/strike","Vencimento","Situação","Resultado"],
          ops.map(o => { const r = resultadoDe(o); return [o.tipo || "", o.ativo || "", `${fmtN(num(o.quantidade),0)} ${o.unidade || ""}`, num(o.preco) ? fmtN(num(o.preco),2) : "-", o.vencimento || "-", o.status || "-", r == null ? "-" : fmt(r)]; }),
          ["Total", "", "", "", "", "", fechadas.length ? fmt(fechadas.reduce((s, v) => s + v, 0)) : "-"], { 2:R, 3:R, 4:C, 5:C, 6:R });
      }
    }

    // 5. Análises cruzadas — o esquema já fica montado desde o começo da safra. Cada quadro sai
    // com números assim que existir o dado de que ele depende; até lá, diz o que falta lançar.
    // Cada quadro só entra quando já tem números de verdade; a seção só aparece se algum entrar.
    let cruzadasAbertas = false;
    const subCruzada = t => {
      if (!cruzadasAbertas) { secao("Análises cruzadas", "Cruzamento entre Programação, Plano de Campo, Pluviometria, Colheita, Vendas e Operações financeiras."); cruzadasAbertas = true; }
      subtitulo(t);
    };
    // Cultura igual em telas diferentes: "Soja" = "SOJA"; "Milho Safrinha" casa com "Milho".
    const chaveCult = s => normalizarNome(s || "").split(" ")[0];
    const precoMedio = {};   // por cultura, só vendas em sacas
    vendas.filter(v => /^sc|saca/i.test(v.unidade || "sc")).forEach(v => {
      const k = chaveCult(v.cultura); precoMedio[k] = precoMedio[k] || { q:0, v:0 };
      precoMedio[k].q += num(v.qtd); precoMedio[k].v += num(v.qtd) * num(v.preco);
    });
    const colhidoPor = tipo => {
      const o = {};
      colheita.filter(r => !tipo || (r.tipo || "verao") === tipo).forEach(r => {
        const k = chaveCult(r.cultura); o[k] = o[k] || { a:0, s:0 }; o[k].a += num(r.areaHa); o[k].s += num(r.sacas);
      });
      return o;
    };

    // 5.1 Custo × produtividade, ponto de equilíbrio e margem — só culturas com colheita ou venda
    const linhasCusto = [];
    temporadas.forEach(([nome, cs]) => {
      const colh = colhidoPor(nome === "Verão" ? "verao" : "inv");
      cs.forEach(c => {
        const k = chaveCult(c.name), g = colh[k], pm = precoMedio[k];
        const scHa = g && g.a > 0 ? g.s / g.a : null;
        const preco = pm && pm.q > 0 ? pm.v / pm.q : null;
        const custoHa = num(c.total);
        if (scHa == null && preco == null) return;
        linhasCusto.push([`${c.name} (${nome})`, fmt(custoHa),
          scHa != null ? fmtN(scHa,1) : "-",
          scHa ? fmt(custoHa / scHa) : "-",
          preco != null ? fmt(preco) : "-",
          preco ? fmtN(custoHa / preco,1) : "-",
          scHa && preco ? fmt((scHa * preco - custoHa) * num(c.areaProg)) : "-"]);
      });
    });
    if (linhasCusto.length) {
      subCruzada("Custo × produtividade, ponto de equilíbrio e margem");
      tabela(["Cultura","Custo/ha","Colhido (sc/ha)","Custo por saca","Preço médio venda","Equilíbrio (sc/ha)","Resultado estimado"],
        linhasCusto, null, { 1:R, 2:R, 3:R, 4:R, 5:R, 6:R });
      doc.setTextColor(...CINZA); doc.setFont("helvetica","italic"); doc.setFontSize(7.6);
      const temEquilibrio = linhasCusto.some(l => l[5] !== "-"), temResultado = linhasCusto.some(l => l[6] !== "-");
      const nota = [temEquilibrio && "Equilíbrio = sacas por hectare que pagam o custo, ao preço médio das vendas.",
                    temResultado && "Resultado = (colhido × preço - custo) × área."].filter(Boolean).join(" ");
      if (nota) { doc.text(nota, m, y - 3); y += 2; }
    }

    // 5.2 Chuva × produtividade por lote (pluviômetro "Lote 13" casa com "LOTE 13 PIVOT 01" pelo número)
    const numLote = s => { const mm = /lote\s*(\d+)/i.exec(String(s || "")); return mm ? mm[1] : null; };
    const pluvPorNum = {};
    Object.entries(porPluv).forEach(([k, rs]) => { const n = numLote(k); if (n) pluvPorNum[n] = (pluvPorNum[n] || []).concat(rs); });
    const lotesPlano = planos.flatMap(([nome, ls]) => ls.map(r => ({ ...r, temporada:nome })));
    const linhasChuva = lotesPlano.map(r => {
      const n = numLote(r.lote), rs = n ? pluvPorNum[n] : null;
      const ini = parseDataBR(r.dataPlantio);
      // Mesmo nome de lote existe no Verão e no Inverno: pelo nome, só vale a colheita da mesma temporada.
      const tipoLote = r.temporada === "Verão" ? "verao" : "inv";
      const colhs = colheita.filter(c => c.loteId ? c.loteId === r.id
        : normalizarNome(c.lote) === normalizarNome(r.lote) && (c.tipo || "verao") === tipoLote);
      const fimColh = colhs.map(c => parseDataBR(c.data)).filter(Boolean).sort((a, b) => b - a)[0];
      const fim = fimColh || hoje;
      const mm = rs && ini ? rs.filter(x => { const d = parseDataBR(x.data); return d && d >= ini && d <= fim; }).reduce((s, x) => s + num(x.mm), 0) : null;
      const a = colhs.reduce((s, c) => s + num(c.areaHa), 0), sc = colhs.reduce((s, c) => s + num(c.sacas), 0);
      return [r.lote || "", `${r.cultura || ""} (${r.temporada})`, r.dataPlantio || "-", mm != null ? fmtN(mm,1) : "-", a > 0 ? fmtN(sc / a,1) : "-"];
    }).filter(l => l[3] !== "-" || l[4] !== "-");
    if (linhasChuva.length) subCruzada("Chuva × produtividade por lote");
    if (linhasChuva.length) tabela(["Lote","Cultura","Plantio","Chuva desde o plantio (mm)","Colhido (sc/ha)"], linhasChuva, null, { 2:C, 3:R, 4:R });

    // 5.3 Vendas × produção
    const culturasArea = {};
    temporadas.forEach(([, cs]) => cs.forEach(c => { const k = chaveCult(c.name); culturasArea[k] = culturasArea[k] || { nome:c.name, a:0 }; culturasArea[k].a += num(c.areaProg); }));
    const colhTudo = colhidoPor(null);
    const linhasVend = Object.entries(culturasArea).map(([k, g]) => {
      const pm = precoMedio[k], ch = colhTudo[k];
      const vend = pm ? pm.q : 0, colh = ch ? ch.s : 0;
      return [g.nome, fmtN(g.a,1), vend ? `${fmtN(vend,0)} sc` : "-", vend && g.a ? fmtN(vend / g.a,1) : "-", colh ? `${fmtN(colh,0)} sc` : "-", colh && vend ? pct(vend, colh) : "-"];
    }).filter(l => l[2] !== "-" || l[4] !== "-");
    if (linhasVend.length) subCruzada("Vendas × produção");
    if (linhasVend.length) tabela(["Cultura","Área (ha)","Vendido","Vendido por ha (sc)","Colhido","% do colhido já vendido"], linhasVend, null, { 1:R, 2:R, 3:R, 4:R, 5:R });

    // 5.4 Proteção (operações financeiras abertas) × vendas
    const abertas = ops.filter(o => !/encerr|liquid|fechad/i.test(o.status || ""));
    if (ops.length) {
      subCruzada("Proteção com operações financeiras");
      const porAtivo = {};
      ops.forEach(o => {
        const k = `${o.ativo || o.tipo || "-"}|${o.unidade || ""}`; porAtivo[k] = porAtivo[k] || { aberta:0, n:0, res:0, temRes:false };
        porAtivo[k].n++;
        if (abertas.includes(o)) porAtivo[k].aberta += num(o.quantidade);
        const r = (o.resultado !== "" && o.resultado != null && !isNaN(Number(o.resultado))) ? Number(o.resultado) : (num(o.precoSaida) ? calcResultadoOperacao(o) : null);
        if (r != null) { porAtivo[k].res += r; porAtivo[k].temRes = true; }
      });
      tabela(["Ativo","Operações","Quantidade em aberto","Resultado das encerradas"],
        Object.entries(porAtivo).map(([k, g]) => { const [a, u] = k.split("|"); return [a, String(g.n), g.aberta ? `${fmtN(g.aberta,0)} ${u}` : "-", g.temRes ? fmt(g.res) : "-"]; }),
        null, { 1:C, 2:R, 3:R });
      const scProt = abertas.filter(o => /^sc|saca/i.test(o.unidade || "")).reduce((s, o) => s + num(o.quantidade), 0);
      const totColh = Object.values(colhTudo).reduce((s, g) => s + g.s, 0), totVend = Object.values(precoMedio).reduce((s, g) => s + g.q, 0);
      if (scProt && (totColh || totVend)) {
        doc.setTextColor(...CINZA); doc.setFont("helvetica","italic"); doc.setFontSize(7.8);
        doc.text(`Sacas protegidas em operações abertas: ${fmtN(scProt,0)} sc` + (totColh ? ` · ${pct(scProt, totColh)} do colhido` : "") + (totVend ? ` · ${pct(scProt, totVend)} do já vendido` : ""), m, y - 2); y += 4;
      }
    }

    // 5.5 Calendário de caixa: pagamentos de compras × recebimentos de vendas
    const caixa = {};
    const chaveMes = d => `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,"0")}`;
    compras.forEach(r => { const d = parseDataBR(r.obs); if (!d) return; const k = chaveMes(d); caixa[k] = caixa[k] || { pag:0, rec:0 }; caixa[k].pag += num(r.valorTotal); });
    vendas.forEach(v => { const p = parseDataFlexivel(v.dataPagamento); if (!p) return; const k = `${p.y}-${String(p.m).padStart(2,"0")}`; caixa[k] = caixa[k] || { pag:0, rec:0 }; caixa[k].rec += num(v.qtd) * num(v.preco); });
    const mesesCx = Object.keys(caixa).sort();
    // Sem nenhum recebimento de venda, o caixa só repetiria o calendário de pagamentos de Compras.
    if (mesesCx.length && mesesCx.some(k => caixa[k].rec > 0)) {
      subCruzada("Calendário de caixa (pagamentos × recebimentos)");
      const MES = ["jan","fev","mar","abr","mai","jun","jul","ago","set","out","nov","dez"];
      let acum = 0;
      tabela(["Mês","Pagamentos (Compras)","Recebimentos (Vendas)","Saldo do mês","Saldo acumulado"],
        mesesCx.map(k => { const g = caixa[k]; acum += g.rec - g.pag; return [`${MES[+k.slice(5)-1]}/${k.slice(0,4)}`, g.pag ? fmt(g.pag) : "-", g.rec ? fmt(g.rec) : "-", fmt(g.rec - g.pag), fmt(acum)]; }),
        null, { 1:R, 2:R, 3:R, 4:R });
    }

    // Rodapé com página
    const total = doc.internal.getNumberOfPages();
    for (let i = 1; i <= total; i++) {
      doc.setPage(i);
      doc.setTextColor(...CINZA); doc.setFont("helvetica","normal"); doc.setFontSize(7.5);
      doc.text(`GC Agro · Relatório para os sócios · ${safraAtiva} · ${hoje.toLocaleDateString("pt-BR")}`, m, H - 7);
      doc.text(`página ${i} de ${total}`, W - m, H - 7, { align:"right" });
    }
    const slug = String(safraAtiva).normalize("NFD").replace(/[̀-ͯ]/g,"").replace(/[^\w-]+/g,"_");
    doc.save(`Relatorio_Socios_${slug}_${hoje.toISOString().slice(0,10)}.pdf`);
  }
  // Apaga todos os lançamentos da pasta aberta, só na safra atual — pra reimportar a planilha limpa.
  // As outras pastas (Adubação, Sementes...) não são tocadas. Pede pra digitar APAGAR e guarda um
  // ponto de retorno antes (Backup → desfazer).
  function apagarTodosDaPasta(categoria) {
    const recs = comprasRecords.filter(r => r.safra===safraAtiva && r.categoria===categoria);
    if (!recs.length) { window.alert("Esta pasta não tem lançamentos nesta safra."); return; }
    const total = recs.reduce((t,r) => t + (Number(r.valorTotal)||0), 0);
    const resp = window.prompt(`Apagar TODOS os ${recs.length} lançamento(s) da pasta "${categoria}" da safra ${safraAtiva}, somando ${fmt(total)}?\n\nSó esta pasta: as outras (Adubação, Sementes...) não são tocadas. Fica um ponto de retorno salvo antes, pra desfazer em Backup.\n\nPra confirmar, digite APAGAR:`);
    if (resp == null || resp.trim().toUpperCase() !== "APAGAR") {
      if (resp != null) window.alert("Não apaguei nada — precisa digitar APAGAR.");
      return;
    }
    salvarSnapshot(`Apagar todos da pasta ${categoria} (${recs.length} lançamento(s), ${fmt(total)})`, { compras: comprasRecords });
    liberarApagarCompras();
    const ids = new Set(recs.map(r => r.id));
    setComprasRecords(rs => rs.filter(r => !ids.has(r.id)));
  }
  function recuperarComprasMarcadas() {
    if (!recuperacao || !recuperacao.itens) return;
    const escolhidas = recuperacao.itens.filter(i => recuperacao.marcados.has(i.chave)).map(i => i.rec);
    if (!escolhidas.length) return;
    if (!window.confirm(`Trazer de volta ${escolhidas.length} compra(s)?\n\nNada do que está na lista hoje é apagado ou alterado — só acrescenta. Fica um ponto de retorno salvo antes.`)) return;
    salvarSnapshot(`Recuperar ${escolhidas.length} compra(s) que sumiram`, { compras: comprasRecords });
    setComprasRecords(rs => {
      const ids = new Set(rs.map(r => r.id));
      const encerradas = new Set((safrasArquivadas||[]).map(a => a && a.nome).filter(Boolean));
      const naSafraCerta = r => (r.safra===safraAtiva || encerradas.has(r.safra)) ? r : { ...r, safra:safraAtiva };
      return [...rs, ...escolhidas.filter(r => !r.id || !ids.has(r.id)).map(r => naSafraCerta(r.id ? r : { ...r, id:newId() }))];
    });
    setRecuperacao(null);
    setBackupMsg({ ok:true, texto:`✓ ${escolhidas.length} compra(s) recuperada(s).` });
    setTimeout(()=>setBackupMsg(null), 8000);
  }
  // Fatia da Programação que a operação vai mexer, já no formato do snapshot.
  function fatiaProgAtual() {
    return appView==="prog_inv" || appView==="resumo_inv"
      ? { prog_inv: dataInverno } : { prog_verao: dataVerao };
  }
  const [conferirVolumes, setConferirVolumes]   = useState(false);
  const [conferirTodosProdutos, setConferirTodosProdutos] = useState(false);
  const [addingColheita, setAddingColheita]     = useState(false);
  const [newColheita, setNewColheita] = useState({tipo:"verao",loteId:"",data:"",areaHa:"",sacas:"",umidade:"",pmg:"",obs:""});
  const [colheitaTipoTab, setColheitaTipoTab] = useState("verao");

  // ── Vendas (registro de vendas de grãos) ──
  const [vendasRecords, setVendasRecords] = useState(() => loadLS(KEY_VENDAS, []));
  const [addingVenda, setAddingVenda]     = useState(false);
  const [vendaFiltroSafra, setVendaFiltroSafra] = useState("Todas");
  const [vendaCulturaTab, setVendaCulturaTab]   = useState("Soja");
  const [newVenda, setNewVenda] = useState({cultura:"Soja",safra:"",qtd:"",unidade:"sc",preco:"",comprador:"",dataEntrega:"",dataPagamento:"",obs:""});
  const [vendaSubmitError, setVendaSubmitError] = useState("");

  // ── Financeiro (NDF, PUT, CALL e outras operações de hedge/proteção) ──
  const [financeiroRecords, setFinanceiroRecords] = useState(() => loadLS(KEY_FINANCEIRO, []));
  const [addingOperacao, setAddingOperacao] = useState(false);
  const [financeiroFiltroTipo, setFinanceiroFiltroTipo] = useState("Todas");
  const [financeiroFiltroStatus, setFinanceiroFiltroStatus] = useState("Todas");
  const [newOperacao, setNewOperacao] = useState({tipo:"NDF",ativo:"",contraparte:"",data:"",vencimento:"",quantidade:"",unidade:"US$",preco:"",strike2:"",strike3:"",premio:"",dataSaida:"",precoSaida:"",status:"Aberta",resultado:"",obs:""});
  // Quantos strikes cada tipo de operação usa: NDF/Put/Call = 1 (preco), Spread/Collar = 2 (+strike2), Seagull = 3 (+strike3).
  const TIPO_N_STRIKES = {"Put Spread":2,"Call Spread":2,"Collar":2,"Seagull":3};
  const [financeiroSubmitError, setFinanceiroSubmitError] = useState("");

  // ── Comissões do gerente (adiantamentos + comissões apuradas por safra) ──
  const [gerenteNome, setGerenteNome] = useState(() => loadLS(KEY_COMISSAO_GERENTE, "Gilberto"));
  const [editingGerenteNome, setEditingGerenteNome] = useState(false);
  const [comissaoAdiant, setComissaoAdiant] = useState(() => loadLS(KEY_COMISSAO_ADIANT, []));
  const [comissaoRecords, setComissaoRecords] = useState(() => loadLS(KEY_COMISSAO_COM, []));
  const [comissaoSafraSel, setComissaoSafraSel] = useState(null);
  const [addingAdiant, setAddingAdiant] = useState(false);
  const [addingComissaoItem, setAddingComissaoItem] = useState(false);
  const [newAdiant, setNewAdiant] = useState({data:"",valor:"",obs:""});
  const [newComissaoItem, setNewComissaoItem] = useState({produto:"",qtd:"",precoUnit:"",total:"",obs:""});
  const [comissaoSubmitError, setComissaoSubmitError] = useState("");

  // ── Pluviometria (controle de chuva por lote, por safra) ──
  const LOTES_CHUVA_PADRAO = ["Lote 11","Lote 13","Lote 39","Lote 40"];
  const [chuvaRecords, setChuvaRecords] = useState(() => loadLS(KEY_CHUVA, []));
  const [chuvaSafraSel, setChuvaSafraSel] = useState(null);
  const [chuvaLoteTab, setChuvaLoteTab] = useState(LOTES_CHUVA_PADRAO[0]);
  const [addingChuva, setAddingChuva] = useState(false);
  const [newChuva, setNewChuva] = useState({data:"",mm:"",obs:""});
  const [chuvaSubmitError, setChuvaSubmitError] = useState("");
  const [novoLoteChuvaNome, setNovoLoteChuvaNome] = useState("");
  // Local da fazenda pra buscar a previsão do tempo (fica no aparelho) e a previsão já buscada.
  const [localFazenda, setLocalFazenda] = useState(() => loadLS("gcagro_local_fazenda", null));
  useEffect(() => { saveLS("gcagro_local_fazenda", localFazenda); }, [localFazenda]);
  const [coordTexto, setCoordTexto] = useState("");
  // Lançar chuva por voz: texto falado/ditado, a lista lida pra conferir e se o microfone está ouvindo.
  const [vozTexto, setVozTexto] = useState("");
  const [vozPrevia, setVozPrevia] = useState(null);   // { itens:[{data,lote,mm,incluir,jaTem}], avisos:[] }
  const [vozOuvindo, setVozOuvindo] = useState(false);
  const [vozMsg, setVozMsg] = useState("");
  const vozRecRef = useRef(null);
  const [previsaoChuva, setPrevisaoChuva] = useState({ chave:"", dados:null, erro:"", carregando:false });

  // ── Estoque de Peças (controle de peças do almoxarifado) ──
  const [pecasRecords, setPecasRecords] = useState(() => loadLS(KEY_ESTOQUE_PECAS, []));
  const [addingPeca, setAddingPeca] = useState(false);
  const [newPeca, setNewPeca] = useState({codigo:"",nome:"",localizacao:"",quantidade:"",obs:""});
  const [pecaSubmitError, setPecaSubmitError] = useState("");
  const [pecaBusca, setPecaBusca] = useState("");
  // Histórico de baixas dadas pela tela de funcionários (estoque.html) — gravado direto
  // no Firebase como nós com push-id (evita duas baixas simultâneas se sobrescreverem).
  const [pecasHistorico, setPecasHistorico] = useState([]);

  // ── Estoque de Insumos (defensivos, adubos, foliares e sementes) ──
  const [insumosEstoqueRecords, setInsumosEstoqueRecords] = useState(() => loadLS(KEY_ESTOQUE_INSUMOS, []));
  const [addingInsumoEstoque, setAddingInsumoEstoque] = useState(false);
  const [newInsumoEstoque, setNewInsumoEstoque] = useState({categoria:GRUPOS_ESTOQUE_INSUMOS[0],nome:"",ingredienteAtivo:"",unidade:"L",quantidade:"",vencimento:"",obs:""});
  const [insumoEstoqueSubmitError, setInsumoEstoqueSubmitError] = useState("");
  const [insumoEstoqueBusca, setInsumoEstoqueBusca] = useState("");
  const [insumoEstoqueCatFiltro, setInsumoEstoqueCatFiltro] = useState("Todas");
  const [insumoSubTab, setInsumoSubTab] = useState("estoque"); // estoque | areas | safras | notas | aplicacoes | custos
  const [kmlMsg, setKmlMsg] = useState(null);
  // Catálogo de consulta (Agrofit): [{nome, ia}], guardado só no aparelho.
  const [catalogoIA, setCatalogoIA] = useState(() => loadLS(KEY_CATALOGO_IA, []));
  useEffect(() => { saveLS(KEY_CATALOGO_IA, catalogoIA); }, [catalogoIA]);
  const [showImportCatalogo, setShowImportCatalogo] = useState(false);
  const [importCatalogoPreview, setImportCatalogoPreview] = useState(null);
  const [importCatalogoErro, setImportCatalogoErro] = useState("");
  const [importCatalogoLidas, setImportCatalogoLidas] = useState(0);
  // {etapa, feitas, total} enquanto processa um arquivo grande, ou null quando não está
  // processando. Um Agrofit de verdade tem muita linha; ler e comparar tudo de uma vez, sem
  // soltar a thread, travava a aba por vários segundos sem nenhum indício de que estava
  // funcionando.
  const [importCatalogoProcessando, setImportCatalogoProcessando] = useState(null);
  const [buscaCatalogo, setBuscaCatalogo] = useState("");
  const [preencherIAMsg, setPreencherIAMsg] = useState(null);
  const [propostaIA, setPropostaIA] = useState(null);
  const [showImportProg, setShowImportProg] = useState(false);
  const [importProgPreview, setImportProgPreview] = useState(null);
  const [importProgErro, setImportProgErro] = useState("");
  // "Substituir": antes de importar, esvazia as categorias que a planilha traz (só nas culturas
  // que ela traz), pra a programação daquela categoria ficar exatamente igual à da planilha em
  // vez de misturar com o que já estava lançado.
  const [importProgSubstituir, setImportProgSubstituir] = useState(false);
  // Importar de outra cultura: apagar antes os produtos que já estão na cultura aberta.
  const [importCultSubstituir, setImportCultSubstituir] = useState(false);
  const MOTIVO_JA_EXISTE = "já existe nesta categoria";
  function linhaImportBloqueada(l) {
    if (!l.motivo) return false;
    return !(importProgSubstituir && l.motivo === MOTIVO_JA_EXISTE);
  }
  const [showImportInsumoEstoque, setShowImportInsumoEstoque] = useState(false);
  const [importInsumoSubstituir, setImportInsumoSubstituir] = useState(false);
  const [importInsumoPreview, setImportInsumoPreview] = useState(null);
  const [importInsumoErro, setImportInsumoErro] = useState("");
  // Importação separada só pra atualizar o Ingrediente Ativo de itens já cadastrados no estoque
  // (casando por Nome) — sem mexer em quantidade/valor/etc., diferente da importação de cima que
  // sempre cria itens novos.
  const [showImportIA, setShowImportIA] = useState(false);
  const [importIAPreview, setImportIAPreview] = useState(null);
  const [importIAErro, setImportIAErro] = useState("");
  const [showImportCompra, setShowImportCompra] = useState(false);
  const [importCompraPreview, setImportCompraPreview] = useState(null);
  const [importCompraErro, setImportCompraErro] = useState("");

  // ── Ajuste manual de estoque (entrada/saída avulsa, pra acerto) ──
  const [movimentacoesEstoqueRecords, setMovimentacoesEstoqueRecords] = useState(() => loadLS(KEY_MOVIMENTACOES_ESTOQUE, []));
  const [addingMovimentacao, setAddingMovimentacao] = useState(false);
  const [newMovimentacao, setNewMovimentacao] = useState({produtoId:"",tipo:"Entrada",quantidade:"",motivo:"",data:""});
  const [movimentacaoSubmitError, setMovimentacaoSubmitError] = useState("");

  // ── Áreas (talhões da fazenda — cadastro fixo, reaproveitado entre safras) ──
  const [areasRecords, setAreasRecords] = useState(() => loadLS(KEY_AREAS, []));
  const [addingArea, setAddingArea] = useState(false);
  const [newArea, setNewArea] = useState({nome:"",areaHa:"",obs:""});
  const [areaSubmitError, setAreaSubmitError] = useState("");
  const [areaKmlMsg, setAreaKmlMsg] = useState(null);

  // ── Safras de cultivo (ciclo: cultura + áreas vinculadas, ex: "Safra Soja 26/27") ──
  // Não confundir com a safra global do app (safraAtiva) — essa é por talhão/cultura.
  const [ciclosRecords, setCiclosRecords] = useState(() => loadLS(KEY_CICLOS, []));
  const [addingCiclo, setAddingCiclo] = useState(false);
  const [newCiclo, setNewCiclo] = useState({nome:"",cultura:CULTURAS_CICLO[0],areaIds:[],dataInicio:"",obs:""});
  const [cicloSubmitError, setCicloSubmitError] = useState("");
  const [expandedCicloId, setExpandedCicloId] = useState(null);

  // ── Notas Fiscais (entrada de estoque com custo — atualiza o custo médio do produto) ──
  const [notasFiscaisRecords, setNotasFiscaisRecords] = useState(() => loadLS(KEY_NOTAS_FISCAIS, []));
  const [addingNota, setAddingNota] = useState(false);
  const [newNota, setNewNota] = useState({fornecedor:"",numero:"",data:"",itens:[],obs:""});
  const [novoItemNota, setNovoItemNota] = useState({produtoId:"",produtoNovoNome:"",categoria:GRUPOS_ESTOQUE_INSUMOS[0],unidade:"L",precoUnitario:"",quantidade:""});
  const [notaSubmitError, setNotaSubmitError] = useState("");
  const [expandedNotaId, setExpandedNotaId] = useState(null);

  // ── Aplicações (planejado → realizado: dá baixa no estoque e calcula custo só ao realizar) ──
  const [aplicacoesRecords, setAplicacoesRecords] = useState(() => loadLS(KEY_APLICACOES, []));
  const [addingAplicacao, setAddingAplicacao] = useState(false);
  const [novaAplicacao, setNovaAplicacao] = useState({cicloId:"",areaIds:[],dataPlanejada:"",vazao:"",capacidadeTanque:"",itens:[],obs:""});
  const [novoItemAplicacao, setNovoItemAplicacao] = useState({produtoId:"",dose:""});
  const [aplicacaoSubmitError, setAplicacaoSubmitError] = useState("");
  const [aplicacaoConfirmMsg, setAplicacaoConfirmMsg] = useState(null);
  const [expandedAplicacaoId, setExpandedAplicacaoId] = useState(null);
  const [aplicacaoFormTab, setAplicacaoFormTab] = useState("produtos"); // "produtos" | "calda"
  const [realizandoAplicacaoId, setRealizandoAplicacaoId] = useState(null);
  const [dataRealizarInput, setDataRealizarInput] = useState("");
  const [printAplicacaoId, setPrintAplicacaoId] = useState(null);

  // ── Auto-save ──
  useEffect(() => { saveLS(KEY_PROG+"_verao", dataVerao); }, [dataVerao]);
  useEffect(() => { saveLS(KEY_PROG+"_inverno", dataInverno); }, [dataInverno]);
  useEffect(() => { saveLS(KEY_COTACAO+"_verao_adub", cotVeraoAdub); }, [cotVeraoAdub]);
  useEffect(() => { saveLS(KEY_COTACAO+"_verao_ins", cotVeraoIns); }, [cotVeraoIns]);
  useEffect(() => { saveLS(KEY_COTACAO+"_inv_adub", cotInvAdub); }, [cotInvAdub]);
  useEffect(() => { saveLS(KEY_COTACAO+"_inv_ins", cotInvIns); }, [cotInvIns]);
  useEffect(() => { saveLS(KEY_COTACAO+"_venc_labels", cotVencLabels); }, [cotVencLabels]);
  useEffect(() => { saveLS(KEY_COTACAO+"_venc_ativos", cotVencAtivos); }, [cotVencAtivos]);
  useEffect(() => { saveLS(KEY_COTACAO+"_produtos_verao_adub", cotAdubProdVerao); }, [cotAdubProdVerao]);
  useEffect(() => { saveLS(KEY_COTACAO+"_produtos_inv_adub", cotAdubProdInv); }, [cotAdubProdInv]);
  useEffect(() => { saveLS(KEY_COTACAO+"_verao_sem", cotVeraoSem); }, [cotVeraoSem]);
  useEffect(() => { saveLS(KEY_COTACAO+"_inv_sem", cotInvSem); }, [cotInvSem]);
  useEffect(() => { saveLS(KEY_COTACAO+"_produtos_verao_ins", cotInsumoProdVerao); }, [cotInsumoProdVerao]);
  useEffect(() => { saveLS(KEY_COTACAO+"_produtos_inv_ins", cotInsumoProdInv); }, [cotInsumoProdInv]);
  useEffect(() => { saveLS(KEY_COTACAO+"_produtos_verao_sem", cotSemProdVerao); }, [cotSemProdVerao]);
  useEffect(() => { saveLS(KEY_COTACAO+"_produtos_inv_sem", cotSemProdInv); }, [cotSemProdInv]);
  useEffect(() => { saveLS(KEY_COTACAO+"_sem_fornecedores", sementesFornecedores); }, [sementesFornecedores]);
  useEffect(() => { saveLS(KEY_COTACAO+"_forn_adub", fornecedoresAdub); }, [fornecedoresAdub]);
  useEffect(() => { saveLS(KEY_COTACAO+"_forn_ins", fornecedoresIns); }, [fornecedoresIns]);

  // ── Sincronização em tempo real via Firebase (fornecedor cota de qualquer aparelho) ──
  useFirebaseSync("gcagro/cotacao/verao_adub", cotVeraoAdub, setCotVeraoAdub);
  useFirebaseSync("gcagro/cotacao/verao_ins", cotVeraoIns, setCotVeraoIns);
  useFirebaseSync("gcagro/cotacao/verao_sem", cotVeraoSem, setCotVeraoSem);
  useFirebaseSync("gcagro/cotacao/inv_adub", cotInvAdub, setCotInvAdub);
  useFirebaseSync("gcagro/cotacao/inv_ins", cotInvIns, setCotInvIns);
  useFirebaseSync("gcagro/cotacao/inv_sem", cotInvSem, setCotInvSem);
  useFirebaseSync("gcagro/cotacao/venc_labels", cotVencLabels, setCotVencLabels);
  useFirebaseSync("gcagro/cotacao/venc_ativos", cotVencAtivos, setCotVencAtivos);
  useFirebaseSync("gcagro/cotacao/produtos_verao_adub", cotAdubProdVerao, setCotAdubProdVerao);
  useFirebaseSync("gcagro/cotacao/produtos_inv_adub", cotAdubProdInv, setCotAdubProdInv);
  useFirebaseSync("gcagro/cotacao/produtos_verao_ins", cotInsumoProdVerao, setCotInsumoProdVerao);
  useFirebaseSync("gcagro/cotacao/produtos_inv_ins", cotInsumoProdInv, setCotInsumoProdInv);
  useFirebaseSync("gcagro/cotacao/produtos_verao_sem", cotSemProdVerao, setCotSemProdVerao);
  useFirebaseSync("gcagro/cotacao/produtos_inv_sem", cotSemProdInv, setCotSemProdInv);
  useFirebaseSync("gcagro/cotacao/sementes_fornecedores", sementesFornecedores, setSementesFornecedores);
  useFirebaseSync("gcagro/cotacao/forn_adub", fornecedoresAdub, setFornecedoresAdub);
  useFirebaseSync("gcagro/cotacao/forn_ins", fornecedoresIns, setFornecedoresIns);
  // ── Sincronização em tempo real via Firebase — demais abas (Programação, Planejamento,
  // Compras, Vendas, Colheita, Safras), pra tudo ficar igual entre PC e celular ──
  useFirebaseSync("gcagro/prog/verao", dataVerao, setDataVerao);
  useFirebaseSync("gcagro/prog/inverno", dataInverno, setDataInverno);
  useFirebaseSync(PATH_COMPRAS, comprasRecords, setComprasRecords, { mesclarPorId:true, limiteApagar:LIMITE_APAGAR_COMPRAS, criarJuntandoCom:PATH_COMPRAS_ANTIGO });
  useFirebaseSync("gcagro/compras_prog_lancadas", comprasProgLancadas, setComprasProgLancadas);
  useFirebaseSync("gcagro/vendas", vendasRecords, setVendasRecords);
  useFirebaseSync("gcagro/financeiro", financeiroRecords, setFinanceiroRecords);
  useFirebaseSync("gcagro/comissao_adiant", comissaoAdiant, setComissaoAdiant);
  useFirebaseSync("gcagro/comissao_com", comissaoRecords, setComissaoRecords);
  useFirebaseSync("gcagro/comissao_gerente", gerenteNome, setGerenteNome);
  useFirebaseSync("gcagro/chuva", chuvaRecords, setChuvaRecords);
  useFirebaseSync("gcagro/estoque_pecas", pecasRecords, setPecasRecords);
  useFirebaseSync("gcagro/estoque_insumos", insumosEstoqueRecords, setInsumosEstoqueRecords);
  useFirebaseSync("gcagro/areas", areasRecords, setAreasRecords);
  useFirebaseSync("gcagro/ciclos", ciclosRecords, setCiclosRecords);
  useFirebaseSync("gcagro/notas_fiscais", notasFiscaisRecords, setNotasFiscaisRecords);
  useFirebaseSync("gcagro/aplicacoes", aplicacoesRecords, setAplicacoesRecords);
  useFirebaseSync("gcagro/movimentacoes_estoque", movimentacoesEstoqueRecords, setMovimentacoesEstoqueRecords);
  // Histórico de baixas: nó com push-ids (não um array simples), então lê direto em vez de useFirebaseSync.
  useEffect(() => {
    if (!fbDb) return;
    const ref = fbDb.ref("gcagro/estoque_pecas_historico");
    const cb = ref.on("value", snap => {
      const val = snap.val() || {};
      const lista = Object.entries(val).map(([key,v]) => ({ key, ...v })).sort((a,b)=>(b.data||0)-(a.data||0));
      setPecasHistorico(lista);
    });
    return () => ref.off("value", cb);
  }, []);
  useFirebaseSync("gcagro/colheita", colheitaRecords, setColheitaRecords);
  useFirebaseSync("gcagro/planejamento/verao", planVerao, setPlanVerao);
  useFirebaseSync("gcagro/planejamento/safrinha", planSafrinha, setPlanSafrinha);
  useFirebaseSync("gcagro/planejamento/obs_verao", planObsVerao, setPlanObsVerao);
  useFirebaseSync("gcagro/planejamento/obs_safrinha", planObsSafrinha, setPlanObsSafrinha);
  useFirebaseSync("gcagro/planejamento/obs_verao2", planObsVerao2, setPlanObsVerao2);
  useFirebaseSync("gcagro/planejamento/obs_safrinha2", planObsSafrinha2, setPlanObsSafrinha2);
  useFirebaseSync("gcagro/planejamento/ts_verao", tsVerao, setTsVerao);
  useFirebaseSync("gcagro/planejamento/ts_safrinha", tsSafrinha, setTsSafrinha);
  // TS/Kit Sulco alimentado sozinho a partir dos produtos das categorias "TS" e "Kit Sulco" na
  // Programação (agrupados por variedade via a Observação de cada produto) — roda de novo toda
  // vez que a Programação muda, mas só mexe nos registros que ele mesmo já criou (origemKey).
  useEffect(() => { setTsVerao(rs => mesclarGruposTS(rs, computarGruposTS(dataVerao, planVerao))); }, [dataVerao, planVerao]);
  useEffect(() => { setTsSafrinha(rs => mesclarGruposTS(rs, computarGruposTS(dataInverno, planSafrinha))); }, [dataInverno, planSafrinha]);
  useFirebaseSync("gcagro/safras/ativa", safraAtiva, setSafraAtiva);
  useFirebaseSync("gcagro/safras/arquivo", safrasArquivadas, setSafrasArquivadas);
  useEffect(() => { saveLS(KEY_SAFRAS+"_ativa", safraAtiva); }, [safraAtiva]);
  useEffect(() => { saveLS(KEY_SAFRAS+"_arquivo", safrasArquivadas); }, [safrasArquivadas]);
  useEffect(() => { saveLS(KEY_COMPRAS, comprasRecords); }, [comprasRecords]);
  useEffect(() => { saveLS(KEY_COMPRAS_PROG, comprasProgLancadas); }, [comprasProgLancadas]);
  // O lançamento automático da Programação só pode rodar depois que o servidor respondeu com a
  // safra ativa, as compras, as marcas de "já lançada" e as duas Programações. Antes disso o
  // aparelho usa o que tem guardado — e num navegador novo isso é o valor de reserva: a safra
  // vinha como "Verão 25/26" (nome que nunca existiu) e as compras vazias. Foi assim que os
  // químicos de Verão foram lançados em 25/10 com a chave "Verão 25/26" e, depois, em dobro.
  // Estes ouvintes são registrados depois dos do useFirebaseSync dos mesmos caminhos, então
  // quando a marca liga o valor do servidor já foi entregue junto (mesmo lote de render).
  const [servidorProntoLancar, setServidorProntoLancar] = useState(!fbDb);
  useEffect(() => {
    if (!fbDb) return;
    const caminhos = ["gcagro/safras/ativa", PATH_COMPRAS, "gcagro/compras_prog_lancadas", "gcagro/prog/verao", "gcagro/prog/inverno"];
    const vistos = new Set();
    const ouvintes = caminhos.map(p => {
      const ref = fbDb.ref(p);
      const cb = ref.on("value", () => {
        vistos.add(p);
        if (vistos.size === caminhos.length) setServidorProntoLancar(true);
      }, () => {});
      return () => ref.off("value", cb);
    });
    return () => ouvintes.forEach(f => f());
  }, []);
  // Chaves que ESTE aparelho já lançou nesta sessão. A marca em comprasProgLancadas é estado do
  // React e só vale no próximo render; se o efeito rodasse de novo antes disso (atualização do
  // servidor chegando no meio), o mesmo produto saía duas vezes — foi o que criou as cópias
  // duplas de 09/12 com milissegundos de diferença. Este registro vale na hora.
  const lancadasNestaSessao = useRef(new Set());
  // Migração: a pasta "Sementes" de Compras era única (não separada por temporada); agora
  // vira "Sementes Verão"/"Sementes Inverno", igual Adubação/Químicos já são — pra não misturar
  // uma cultura com o mesmo nome nas duas programações (ex: Milho). Lançamentos antigos (categoria
  // exatamente "Sementes") viram "Sementes Verão" por padrão. Idempotente — some sozinho depois.
  useEffect(() => {
    if (comprasRecords.some(r => r.categoria === "Sementes")) {
      setComprasRecords(rs => rs.map(r => r.categoria === "Sementes" ? { ...r, categoria: "Sementes Verão" } : r));
    }
  }, [comprasRecords]);
  // Produto comprado fora de cotação (preço + revenda + vencimento preenchidos direto na
  // Programação) vira lançamento em Compras sozinho, na pasta da categoria dele. Fechar cotação
  // já fazia isso; esse caminho não fazia, e o produto ficava comprado na Programação e invisível
  // em Compras. Cria o que falta e atualiza o que mudou de valor — nunca apaga: se o produto sair
  // da Programação, o lançamento fica em Compras pra ser removido à mão, porque apagar registro
  // financeiro sozinho é perigoso demais.
  useEffect(() => {
    if (!servidorProntoLancar || !safraAtiva) return;
    // Chave antiga com acento "separado" (e + ´): desde que normalizarNome passou a tirar esse
    // acento, a chave nova do mesmo produto sai sem ele. Atualiza as chaves guardadas antes de
    // comparar, senão o automático acharia que é produto novo e lançaria a compra de novo.
    // Só a parte do nome do produto (4ª da chave) é refeita; o resto ("Verão", safra) fica
    // exatamente como a chave nova monta, com acento junto.
    const semMarca = k => { const p = String(k).split("|");
      if (p.length < 5) return k;
      p[3] = normalizarNome(p[3]); return p.join("|"); };
    const temMarca = k => typeof k === "string" && /[\u0300-\u036f]/.test(k) && semMarca(k) !== k;
    if (comprasRecords.some(r => temMarca(r.origemProg)) || comprasProgLancadas.some(temMarca)) {
      setComprasRecords(rs => rs.map(r => temMarca(r.origemProg) ? { ...r, origemProg: semMarca(r.origemProg) } : r));
      setComprasProgLancadas(ls => [...new Set(ls.map(k => temMarca(k) ? semMarca(k) : k))]);
      return;
    }
    const desejados = [
      ...comprasDaProgramacao(dataVerao, "Verão", safraAtiva),
      ...comprasDaProgramacao(dataInverno, "Inverno", safraAtiva),
    ];
    // Lançamento criado pela versão antiga (uma linha por cultura) sai de cena: os somados por
    // produto tomam o lugar dele. Só descarta o que foi criado automaticamente — lançamento
    // digitado ou importado à mão não tem origemProg e nunca é tocado.
    const antigos = comprasRecords.filter(r => r.origemProg && !r.origemProg.startsWith(PREFIXO_ORIGEM_PROG+"|"));
    if (antigos.length) {
      salvarSnapshot(`Juntar ${antigos.length} lançamento(s) da Programação por produto`, { compras: comprasRecords });
      liberarApagarCompras();
      setComprasRecords(rs => rs.filter(r => !r.origemProg || r.origemProg.startsWith(PREFIXO_ORIGEM_PROG+"|")));
      return;
    }
    if (!desejados.length) return;
    const porOrigem = new Map(comprasRecords.filter(r=>r.origemProg).map(r=>[r.origemProg, r]));
    // A chave de origem leva o nome da safra ("v3|Verão 25/26|Verão|dotte|L"). Quando a safra
    // ativa troca de nome, a chave muda e o mesmo produto era lançado DE NOVO em Compras
    // (aconteceu ao virar "SAFRA 26/27": 11 químicos em dobro). Por isso também casa pela chave
    // sem a safra, dentro da mesma pasta de safra — e o lançamento antigo só troca de chave.
    const semSafra = k => String(k||"").split("|").filter((_,i)=>i!==1).join("|");
    const porOrigemSemSafra = new Map(comprasRecords.filter(r=>r.origemProg).map(r=>[semSafra(r.origemProg)+"#"+r.safra, r]));
    const lancamentoAtual = d => porOrigem.get(d.origemProg) || porOrigemSemSafra.get(semSafra(d.origemProg)+"#"+d.safra);
    // Lançado uma vez, nunca mais é recriado: se o registro não está mais em Compras é porque
    // foi removido de propósito, e recriar em seguida deixava impossível apagar.
    const jaLancadas = new Set(comprasProgLancadas);
    // Produto que já tem lançamento próprio na mesma pasta — fechamento de cotação, digitado à
    // mão ou importado de planilha — não é lançado de novo: a compra já está registrada.
    // A comparação NÃO exige nome idêntico. O caminho normal é comprar um produto que não estava
    // na Programação (a compra entra pela planilha do grupo de compras) e só depois cadastrá-lo à
    // mão na cultura onde foi usado — e nesse cadastro o nome sai um pouco diferente do que veio
    // na nota ("Fox Xpro" x "Fox Xpro Bayer"). Comparando só o nome exato, o automático criava uma
    // SEGUNDA compra em cima da que já estava lançada.
    // De propósito mais restrito que a marca "fora da Programação" da tela de Compras: lá errar
    // pra frouxo só deixa de avisar; aqui deixaria uma compra de verdade sem nunca aparecer.
    const chavesPorPasta = {};
    comprasRecords.filter(r => !r.origemProg).forEach(r => {
      const pasta = r.safra + "|" + r.categoria;
      (chavesPorPasta[pasta] = chavesPorPasta[pasta] || []).push(chaveProduto(r.produto||""));
    });
    const jaRegistrado = d => {
      const alvo = chaveProduto(d.produto||"");
      return (chavesPorPasta[d.safra + "|" + d.categoria] || [])
        .some(k => k === alvo || mesmoProdutoQuaseIgual(k, alvo) || nomeComecaComOOutro(k, alvo));
    };
    const novos = desejados.filter(d => !lancamentoAtual(d) && !jaLancadas.has(d.origemProg)
      && !lancadasNestaSessao.current.has(d.origemProg) && !jaRegistrado(d));
    novos.forEach(d => lancadasNestaSessao.current.add(d.origemProg));
    const mudados = desejados.filter(d => {
      const atual = lancamentoAtual(d);
      if (!atual) return false;
      return atual.origemProg!==d.origemProg || atual.produto!==d.produto || atual.categoria!==d.categoria || atual.unidade!==d.unidade
        || atual.quantidade!==d.quantidade || atual.precoUnitario!==d.precoUnitario
        || atual.fornecedor!==d.fornecedor || atual.obs!==d.obs;
    });
    if (!novos.length && !mudados.length) return;
    // Lote grande (tipicamente a primeira vez, quando a Programação inteira já está preenchida)
    // ganha um ponto de retorno antes — um lançamento avulso não precisa, é fácil remover à mão.
    if (novos.length >= 5) salvarSnapshot(`Lançar ${novos.length} compra(s) da Programação`, { compras: comprasRecords });
    // Chaveado pelo id do lançamento que muda (a chave de origem dele pode ser a antiga).
    const porIdMudado = new Map(mudados.map(d=>[lancamentoAtual(d).id, d]));
    setComprasRecords(rs => [
      ...rs.map(r => {
        const d = r.origemProg && porIdMudado.get(r.id);
        return d ? { ...r, ...d } : r;
      }),
      ...novos.map(d => ({ id:newId(), data:new Date().toLocaleDateString("pt-BR"), ...d })),
    ]);
    // Lançamento que só trocou de chave (safra renomeada) também fica marcado como já lançado:
    // apagado depois, não volta.
    const chavesNovas = [...novos, ...mudados].map(d=>d.origemProg).filter(k => !jaLancadas.has(k));
    if (chavesNovas.length) setComprasProgLancadas(ls => [...new Set([...ls, ...chavesNovas])]);
  }, [dataVerao, dataInverno, safraAtiva, comprasRecords, comprasProgLancadas, servidorProntoLancar]);
  useEffect(() => { saveLS(KEY_PLANEJAMENTO+"_verao", planVerao); }, [planVerao]);
  useEffect(() => { saveLS(KEY_PLANEJAMENTO+"_safrinha", planSafrinha); }, [planSafrinha]);
  useEffect(() => { saveLS(KEY_PLANEJAMENTO+"_obs_verao", planObsVerao); }, [planObsVerao]);
  useEffect(() => { saveLS(KEY_PLANEJAMENTO+"_obs_safrinha", planObsSafrinha); }, [planObsSafrinha]);
  useEffect(() => { saveLS(KEY_PLANEJAMENTO+"_obs_verao2", planObsVerao2); }, [planObsVerao2]);
  useEffect(() => { saveLS(KEY_PLANEJAMENTO+"_obs_safrinha2", planObsSafrinha2); }, [planObsSafrinha2]);
  useEffect(() => { saveLS(KEY_PLANEJAMENTO+"_ts_verao", tsVerao); }, [tsVerao]);
  useEffect(() => { saveLS(KEY_PLANEJAMENTO+"_ts_safrinha", tsSafrinha); }, [tsSafrinha]);
  useEffect(() => { saveLS(KEY_COLHEITA, colheitaRecords); }, [colheitaRecords]);
  useEffect(() => { saveLS(KEY_VENDAS, vendasRecords); }, [vendasRecords]);
  useEffect(() => { saveLS(KEY_ESTOQUE_PECAS, pecasRecords); }, [pecasRecords]);
  useEffect(() => { saveLS(KEY_ESTOQUE_INSUMOS, insumosEstoqueRecords); }, [insumosEstoqueRecords]);
  useEffect(() => { saveLS(KEY_AREAS, areasRecords); }, [areasRecords]);
  useEffect(() => { saveLS(KEY_CICLOS, ciclosRecords); }, [ciclosRecords]);
  useEffect(() => { saveLS(KEY_NOTAS_FISCAIS, notasFiscaisRecords); }, [notasFiscaisRecords]);
  useEffect(() => { saveLS(KEY_APLICACOES, aplicacoesRecords); }, [aplicacoesRecords]);
  useEffect(() => { saveLS(KEY_MOVIMENTACOES_ESTOQUE, movimentacoesEstoqueRecords); }, [movimentacoesEstoqueRecords]);
  useEffect(() => { saveLS(KEY_FINANCEIRO, financeiroRecords); }, [financeiroRecords]);
  useEffect(() => { saveLS(KEY_COMISSAO_ADIANT, comissaoAdiant); }, [comissaoAdiant]);
  useEffect(() => { saveLS(KEY_COMISSAO_COM, comissaoRecords); }, [comissaoRecords]);
  useEffect(() => { saveLS(KEY_COMISSAO_GERENTE, gerenteNome); }, [gerenteNome]);
  useEffect(() => { saveLS(KEY_CHUVA, chuvaRecords); }, [chuvaRecords]);

  const resolveLote = useMemo(() => makeLoteResolver(planVerao, planSafrinha), [planVerao, planSafrinha]);
  const lotesDisponiveis = newColheita.tipo === "verao" ? planVerao : planSafrinha;

  // ── Derived products ──
  const prodVeraoAdub = useMemo(() => derivarAdubacao(dataVerao), [dataVerao]);
  const prodVeraoIns  = useMemo(() => derivarProdutos(dataVerao, true), [dataVerao]);
  const prodInvAdub   = useMemo(() => derivarAdubacao(dataInverno), [dataInverno]);
  const prodInvIns    = useMemo(() => derivarProdutos(dataInverno, true), [dataInverno]);

  // ── Context helpers ──
  const isVerao = appView.startsWith("prog_verao") || appView.startsWith("cot_verao") || appView.startsWith("resumo_verao");
  const isInverno = appView.startsWith("prog_inv") || appView.startsWith("cot_inv") || appView.startsWith("resumo_inv");
  const data = isVerao ? dataVerao : dataInverno;
  const setData = isVerao ? setDataVerao : setDataInverno;
  const activeCulture = isVerao ? activeCultureVerao : activeCultureInverno;
  const setActiveCulture = isVerao ? setActiveCultureVerao : setActiveCultureInverno;
  // A cultura aberta precisa existir: o padrão é "Soja"/"Milho", e se essa cultura foi removida a
  // tela mostrava uma cultura fantasma vazia (parecia que o Milho apagado "voltava"). Cai na
  // primeira cultura ativa que existe (ou na primeira de todas).
  useEffect(() => {
    [[dataVerao, activeCultureVerao, setActiveCultureVerao], [dataInverno, activeCultureInverno, setActiveCultureInverno]].forEach(([dados, atual, setAtual]) => {
      if (!dados || dados[atual]) return;
      const nomes = Object.keys(dados);
      const prox = nomes.find(n => dados[n] && dados[n].ativo !== false) || nomes[0];
      if (prox && prox !== atual) setAtual(prox);
    });
  }, [dataVerao, dataInverno, activeCultureVerao, activeCultureInverno]);
  const cultureColors = isVerao ? CULTURE_COLORS_VERAO : CULTURE_COLORS_INVERNO;
  const culture = data[activeCulture] || { area:0, ativo:true, op_costs:{}, categories:[] };
  const colorsBase = cultureColors[activeCulture] || { bg:"#37474f", light:"#f5f5f5", accent:"#546e7a", badge:"#78909c" };
  // No tema escuro: fundo claro da cultura vira o tom escuro dela, e as cores de texto clareiam.
  // bgTxt = a cor da cultura quando usada como TEXTO (no claro é a própria bg, escura).
  const colors = temaEscuro
    ? { ...colorsBase, light: corEscura(colorsBase.light, "bg"), accent: corEscura(colorsBase.accent, "fg"), bgTxt: corEscura(colorsBase.bg, "fg") }
    : { ...colorsBase, bgTxt: colorsBase.bg };

  // ── Cotação context helpers ──
  function getCotData(ctx) {
    if (!ctx) return {};
    if (ctx.safra==="verao" && ctx.tipo==="adub") return cotVeraoAdub;
    if (ctx.safra==="verao" && ctx.tipo==="ins")  return cotVeraoIns;
    if (ctx.safra==="verao" && ctx.tipo==="sem")  return cotVeraoSem;
    if (ctx.safra==="inv"   && ctx.tipo==="adub") return cotInvAdub;
    if (ctx.safra==="inv"   && ctx.tipo==="ins")  return cotInvIns;
    if (ctx.safra==="inv"   && ctx.tipo==="sem")  return cotInvSem;
    return {};
  }
  function setCotData(ctx, val) {
    if (!ctx) return;
    if (ctx.safra==="verao" && ctx.tipo==="adub") setCotVeraoAdub(val);
    if (ctx.safra==="verao" && ctx.tipo==="ins")  setCotVeraoIns(val);
    if (ctx.safra==="verao" && ctx.tipo==="sem")  setCotVeraoSem(val);
    if (ctx.safra==="inv"   && ctx.tipo==="adub") setCotInvAdub(val);
    if (ctx.safra==="inv"   && ctx.tipo==="ins")  setCotInvIns(val);
    if (ctx.safra==="inv"   && ctx.tipo==="sem")  setCotInvSem(val);
  }
  function getProdutos(ctx) {
    if (!ctx) return [];
    if (ctx.safra==="verao" && ctx.tipo==="adub") return cotAdubProdVerao;
    if (ctx.safra==="verao" && ctx.tipo==="ins")  return cotInsumoProdVerao;
    if (ctx.safra==="verao" && ctx.tipo==="sem")  return cotSemProdVerao;
    if (ctx.safra==="inv"   && ctx.tipo==="adub") return cotAdubProdInv;
    if (ctx.safra==="inv"   && ctx.tipo==="ins")  return cotInsumoProdInv;
    if (ctx.safra==="inv"   && ctx.tipo==="sem")  return cotSemProdInv;
    return [];
  }
  function setProdutosCtx(ctx, val) {
    if (!ctx) return;
    if (ctx.safra==="verao" && ctx.tipo==="adub") setCotAdubProdVerao(val);
    if (ctx.safra==="verao" && ctx.tipo==="ins")  setCotInsumoProdVerao(val);
    if (ctx.safra==="verao" && ctx.tipo==="sem")  setCotSemProdVerao(val);
    if (ctx.safra==="inv"   && ctx.tipo==="adub") setCotAdubProdInv(val);
    if (ctx.safra==="inv"   && ctx.tipo==="ins")  setCotInsumoProdInv(val);
    if (ctx.safra==="inv"   && ctx.tipo==="sem")  setCotSemProdInv(val);
  }
  // Zera a lista desta cotação. Necessário na virada de safra: o "Gerar Cotação" só ACRESCENTA
  // o que falta (pra não apagar linha editada à mão no meio de uma cotação em andamento), então
  // sem limpar, produto da safra passada continua pendurado na planilha mandada pro fornecedor.
  // Os preços já cotados vão junto — senão preço do ano passado reaparece assim que um produto
  // de mesmo nome for gerado de novo. Programação e Compras não são tocadas.
  function limparCotacao() {
    if (!cotContext) return;
    const n = getProdutos(cotContext).length;
    if (!n) { window.alert("Esta cotação já está vazia."); return; }
    if (!window.confirm(`Remover os ${n} produtos desta cotação e apagar os preços já cotados?\n\nA Programação e as Compras não são alteradas — depois é só clicar em "Gerar Cotação" na Programação pra montar a lista da safra nova.`)) return;
    salvarSnapshot("Limpar lista da cotação", { cot: { ctx: cotContext, produtos: getProdutos(cotContext), dados: getCotData(cotContext) } });
    setProdutosCtx(cotContext, []);
    setCotData(cotContext, {});
  }
  function getFornecedorList(tipo) {
    return tipo==="adub" ? fornecedoresAdub : tipo==="sem" ? sementesFornecedores : fornecedoresIns;
  }
  function setFornecedorList(tipo, updater) {
    const setter = tipo==="adub" ? setFornecedoresAdub : tipo==="sem" ? setSementesFornecedores : setFornecedoresIns;
    setter(updater);
  }
  function getFornecedores(ctx) {
    if (!ctx) return fornecedoresIns;
    return getFornecedorList(ctx.tipo);
  }
  function addFornecedor(tipo, nome) {
    const n = (nome||"").trim();
    if (!n) return;
    setFornecedorList(tipo, list => list.some(f=>f.nome.toLowerCase()===n.toLowerCase()) ? list : [...list, {nome:n, telefone:"", token:genToken(n)}]);
  }
  function removeFornecedor(tipo, nome) {
    if (!window.confirm(`Remover fornecedor "${nome}"?`)) return;
    setFornecedorList(tipo, list => list.filter(f=>f.nome!==nome));
  }
  function updateFornecedor(tipo, nome, field, value) {
    setFornecedorList(tipo, list => list.map(f => f.nome===nome ? {...f, [field]: value} : f));
  }
  function regenToken(tipo, nome) {
    updateFornecedor(tipo, nome, "token", genToken(nome));
  }
  function addSementeFornecedor() {
    addFornecedor("sem", newSemFornecedor);
    setNewSemFornecedor("");
  }
  function removeSementeFornecedor(nome) {
    removeFornecedor("sem", nome);
  }
  // ── Vencimentos de pagamento (duas datas manuais por cotação) ──
  function getVencLabels(ctx) {
    const k = ctx ? ctx.safra+"_"+ctx.tipo : null;
    return (k && cotVencLabels[k]) || {v1:"Pagamento 1", v2:"Pagamento 2"};
  }
  function setVencLabel(ctx, vk, label) {
    if (!ctx) return;
    const k = ctx.safra+"_"+ctx.tipo;
    setCotVencLabels(prev => ({...prev, [k]: {...(prev[k]||{v1:"Pagamento 1",v2:"Pagamento 2"}), [vk]: label}}));
  }
  // Permite excluir uma das duas datas de pagamento quando a cotação não precisa das duas
  // opções — ex: só faz sentido pagar no vencimento mais distante. Não deixa remover as duas.
  function getVencAtivos(ctx) {
    const k = ctx ? ctx.safra+"_"+ctx.tipo : null;
    return (k && cotVencAtivos[k]) || {v1:true, v2:true};
  }
  function setVencAtivo(ctx, vk, ativo) {
    if (!ctx) return;
    const k = ctx.safra+"_"+ctx.tipo;
    setCotVencAtivos(prev => {
      const atual = prev[k] || {v1:true, v2:true};
      if (!ativo && !Object.entries(atual).some(([ovk,v])=>ovk!==vk&&v)) return prev; // não deixa remover a última ativa
      return {...prev, [k]: {...atual, [vk]: ativo}};
    });
  }

  // ── Cotação Adubação/Sementes: CRUD das listas editáveis ──
  function setAduboProdutos(ctx, updater) {
    if (!ctx || ctx.tipo!=="adub") return;
    if (ctx.safra==="verao") setCotAdubProdVerao(updater); else setCotAdubProdInv(updater);
  }
  function addAduboRow() {
    if (!newAdubo.nome.trim() || !cotContext) return;
    setAduboProdutos(cotContext, list => adicionarOuSomarProduto(list, { nome:newAdubo.nome.trim(), unidade:newAdubo.unidade,
      qtd_total:parseFloat(newAdubo.qtd_total)||0, categoria:"Adubação", preco_ref:parseFloat(newAdubo.preco_ref)||0, ingrediente_ativo:"" }));
    setNewAdubo({nome:"",unidade:"TN",qtd_total:"",preco_ref:""});
    setAddingAdubo(false);
  }
  function updateAduboField(nome, field, value) {
    if (!cotContext) return;
    setAduboProdutos(cotContext, list => list.map(p => p.nome===nome
      ? { ...p, [field]: ["qtd_total","preco_ref"].includes(field) ? (parseNumBR(value)||0) : value }
      : p));
  }
  function deleteAduboRow(nome) {
    if (!cotContext) return;
    if (!window.confirm(`Remover "${nome}" da lista de cotação?`)) return;
    setAduboProdutos(cotContext, list => list.filter(p => p.nome!==nome));
  }
  function setSementeProdutos(ctx, updater) {
    if (!ctx || ctx.tipo!=="sem") return;
    if (ctx.safra==="verao") setCotSemProdVerao(updater); else setCotSemProdInv(updater);
  }
  function addSementeRow() {
    if (!newSemente.nome.trim() || !cotContext) return;
    setSementeProdutos(cotContext, list => adicionarOuSomarProduto(list, { nome:newSemente.nome.trim(), unidade:newSemente.unidade,
      qtd_total:parseFloat(newSemente.qtd_total)||0, categoria:"Sementes", preco_ref:parseFloat(newSemente.preco_ref)||0, ingrediente_ativo:"" }));
    setNewSemente({nome:"",unidade:"bag",qtd_total:"",preco_ref:""});
    setAddingSemente(false);
  }
  function updateSementeField(nome, field, value) {
    if (!cotContext) return;
    setSementeProdutos(cotContext, list => list.map(p => p.nome===nome
      ? { ...p, [field]: ["qtd_total","preco_ref"].includes(field) ? (parseNumBR(value)||0) : value }
      : p));
  }
  function deleteSementeRow(nome) {
    if (!cotContext) return;
    if (!window.confirm(`Remover "${nome}" da lista de cotação?`)) return;
    setSementeProdutos(cotContext, list => list.filter(p => p.nome!==nome));
  }
  function setInsumoProdutos(ctx, updater) {
    if (!ctx || ctx.tipo!=="ins") return;
    if (ctx.safra==="verao") setCotInsumoProdVerao(updater); else setCotInsumoProdInv(updater);
  }
  function addInsumoRow() {
    if (!newInsumo.nome.trim() || !cotContext) return;
    setInsumoProdutos(cotContext, list => adicionarOuSomarProduto(list, { nome:newInsumo.nome.trim(), unidade:newInsumo.unidade,
      qtd_total:parseFloat(newInsumo.qtd_total)||0, categoria:newInsumo.categoria, preco_ref:parseFloat(newInsumo.preco_ref)||0,
      ingrediente_ativo:newInsumo.ingrediente_ativo.trim() }));
    setNewInsumo({nome:"",unidade:"L",qtd_total:"",preco_ref:"",categoria:CATEGORIAS_INSUMOS[0],ingrediente_ativo:""});
    setAddingInsumo(false);
  }
  function updateInsumoField(nome, field, value) {
    if (!cotContext) return;
    setInsumoProdutos(cotContext, list => list.map(p => p.nome===nome
      ? { ...p, [field]: ["qtd_total","preco_ref"].includes(field) ? (parseNumBR(value)||0) : value }
      : p));
  }
  function deleteInsumoRow(nome) {
    if (!cotContext) return;
    if (!window.confirm(`Remover "${nome}" da lista de cotação?`)) return;
    setInsumoProdutos(cotContext, list => list.filter(p => p.nome!==nome));
  }

  // ── Programação helpers ──
  function toggleCat(idx) { setExpandedCats(e=>({...e,[activeCulture+idx]:!e[activeCulture+idx]})); }
  function toggleCultura(nome) {
    setData(d=>{ const nd=JSON.parse(JSON.stringify(d)); if(!nd[nome]) return nd;
      nd[nome].ativo=!nd[nome].ativo;
      // Reativada sem nenhum produto: já vem com os produtos dela na safra anterior.
      const vazia = !((nd[nome].categories)||[]).some(cat=>((cat&&cat.products)||[]).length);
      if (nd[nome].ativo && vazia) {
        const ant = culturaDaSafraAnterior(nome, safrasArquivadas, isVerao);
        if (ant) nd[nome] = { ...ant.cultura, area: Number(nd[nome].area)||0, ativo: true, noPlano: nd[nome].noPlano, daSafraAnterior: ant.safra };
      }
      return nd; });
  }
  function deleteCultura(nome) {
    if (!window.confirm(`Remover cultura "${nome}"?`)) return;
    salvarSnapshot(`Remover cultura ${nome}`, fatiaProgAtual());
    setData(d=>{ const nd=JSON.parse(JSON.stringify(d)); delete nd[nome]; return nd; });
  }
  // Importa categorias/produtos de outra cultura da mesma safra (Verão ou Inverno) para
  // abastecer uma cultura vazia/recém-ativada com uma base de produtos já usados. Faz merge:
  // categorias que já existem no destino ganham só os produtos que ainda não têm (por nome);
  // categorias novas são criadas. A área de cada produto importado é ajustada pra área da
  // cultura destino, e preco_compra/fornecedor_compra são zerados (ainda não comprado).
  // outraSafra=true: a cultura de origem está na OUTRA Programação (ex.: Milho do Verão
  // copiado pro Milho Semente, que fica no Inverno).
  // origemPronta: a cultura já montada (ex.: a mesma cultura numa safra arquivada).
  function importarProdutosDeCultura(origemNome, outraSafra=false, origemPronta=null) {
    const fonte = outraSafra ? (isVerao ? dataInverno : dataVerao) : data;
    if (!origemPronta && (!origemNome || !fonte[origemNome] || (!outraSafra && origemNome===activeCulture))) return;
    const origemCopia = completarListasProg({ x: origemPronta || fonte[origemNome] }).x;
    // "Apagar os que já estão aqui": esvazia todas as categorias da cultura aberta antes de
    // copiar. Pede confirmação e guarda um ponto de retorno (dá pra desfazer no Backup).
    const substituir = importCultSubstituir;
    if (substituir) {
      const n = (data[activeCulture]?.categories||[]).reduce((s,c)=>s+(c.products||[]).length,0);
      if (n>0 && !window.confirm(`Isso vai APAGAR os ${n} produto(s) que já estão em ${activeCulture} e colocar no lugar os produtos de ${origemNome}. Confirma?`)) return;
      salvarSnapshot(`Importar de ${origemNome} para ${activeCulture} (substituindo)`, fatiaProgAtual());
    }
    setData(d=>{
      const nd = JSON.parse(JSON.stringify(d));
      const origem = (outraSafra || origemPronta) ? origemCopia : d[origemNome];
      const alvo = nd[activeCulture];
      if (!Array.isArray(alvo.categories)) alvo.categories = [];
      if (substituir) (alvo.categories||[]).forEach(c=>{ c.products = []; });
      // Cultura destino ainda sem área (ex.: Milho Semente nasce com 0 ha): mantém a área do
      // produto de origem, senão tudo entraria com quantidade zero.
      const areaAlvo = Number(alvo.area) > 0 ? alvo.area : null;
      (origem.categories||[]).forEach(catOrigem=>{
        let catAlvo = (alvo.categories||[]).find(c=>c.name===catOrigem.name);
        if (!catAlvo) { catAlvo = { name:catOrigem.name, products:[] }; alvo.categories.push(catAlvo); }
        if (!catAlvo.products) catAlvo.products = [];
        const nomeDe = p => String((p && p.produto) || "").trim().toLowerCase();
        const nomesExistentes = new Set(catAlvo.products.map(nomeDe));
        (catOrigem.products||[]).forEach(p=>{
          if (!p || !nomeDe(p) || nomesExistentes.has(nomeDe(p))) return;
          nomesExistentes.add(nomeDe(p));
          catAlvo.products.push({ ...p, area: areaAlvo ?? p.area, preco_compra:null, fornecedor_compra:null });
        });
      });
      return nd;
    });
    setShowImportModal(false);
    setImportCultSubstituir(false);
  }
  // Só atualiza o campo do produto na Programação — nunca cria nem atualiza nada em Compras
  // sozinho. O fluxo de verdade é sempre Planejamento/Compras alimentando a Programação (via
  // "Atualizar Custo na Programação" e "Fechar Cotação"), nunca o contrário: editar Preço,
  // Revenda ou Vencimento direto num produto aqui é só informação de referência.
  function updateField(catIdx, prodIdx, field, value) {
    const cat = data[activeCulture].categories[catIdx];
    const pAtual = cat.products[prodIdx];
    // Compra(R$) vazio precisa virar null, não 0: parseNumBR("") sempre devolve 0, e um clique
    // sem querer no campo (abre e fecha sem digitar nada) gravava R$ 0,00 — que produtoJaResolvido
    // e a marcação "comprado" tratam como compra fechada, tirando o produto da soma da Cotação
    // sem nenhuma compra ter acontecido de verdade. Isso também é o que deixava o campo preso: sem
    // isso, apagar o valor e sair sempre voltava a gravar 0 em vez de ficar vazio de novo.
    const vazio = field==="preco_compra" && !String(value||"").trim();
    const novoValor = vazio ? null
      : ["produto","fase","obs","revenda","vencimento","ingrediente_ativo","unidade"].includes(field)?value:parseNumBR(value);
    if (novoValor === pAtual[field]) return;
    setData(d=>{
      const nd=JSON.parse(JSON.stringify(d));
      const prod = nd[activeCulture].categories[catIdx].products[prodIdx];
      prod[field] = novoValor;
      // I.A. digitado à mão deixa de contar como preenchimento automático — assim o "limpar os
      // automáticos" não apaga o que eu conferi e corrigi.
      if (field === "ingrediente_ativo") prod.ia_auto = false;
      return nd;
    });
  }
  // Preenche sozinho o Ingrediente Ativo dos produtos que estão com o campo vazio, consultando o
  // catálogo importado (Agrofit), o estoque de insumos e os produtos que já têm I.A. preenchido.
  // Só mexe em campo vazio — o que eu digitei à mão nunca é sobrescrito. Adubação e Sementes ficam
  // de fora: ali "ingrediente ativo" não quer dizer nada.
  // Monta os índices de consulta. Nome que aparece mais de uma vez com ingredientes DIFERENTES
  // (comum no Agrofit: o mesmo nome comercial registrado por empresas diferentes, ou em
  // formulações diferentes) vira ambíguo e é DESCARTADO do índice — preencher com o primeiro que
  // aparece é justamente o que colocava ingrediente errado.
  function indiceIA(pares) {
    const mapa = new Map();
    const ambiguos = new Set();
    pares.forEach(({ nome, ia }) => {
      const k = normalizarNome(nome);
      const v = (ia||"").trim();
      if (!k || !v) return;
      if (ambiguos.has(k)) return;
      const atual = mapa.get(k);
      if (atual == null) { mapa.set(k, v); return; }
      if (normalizarNome(atual) === normalizarNome(v)) return;
      // Mesmo aqui — nome repetido no estoque ou na Programação — duas descrições parecidas do
      // mesmo ingrediente (pontuação, ordem, concentração) não contam como conflito de verdade;
      // só diverge quando o texto é realmente diferente. Fica a descrição mais completa.
      if (similaridadeNomes(atual, v) >= LIMIAR_MESMA_IA) { if (v.length > atual.length) mapa.set(k, v); return; }
      mapa.delete(k); ambiguos.add(k);
    });
    return { mapa, ambiguos };
  }
  function mapasIA() {
    // Produto marcado como conflitante na importação (o mesmo nome com ingredientes diferentes)
    // fica fora da consulta: é melhor deixar em branco do que escolher um dos dois.
    const cat = indiceIA(catalogoIA.filter(i => !i.amb).map(i => ({ nome:i.nome, ia:i.ia })));
    const est = indiceIA(insumosEstoqueRecords.map(r => ({ nome:r.nome, ia:r.ingredienteAtivo })));
    const prog = [];
    [dataVerao, dataInverno].forEach(d => Object.values(d||{}).forEach(c => (c.categories||[]).forEach(ct => (ct.products||[]).forEach(p => {
      // Só produto conferido à mão vira fonte pros outros: se um I.A. preenchido automaticamente
      // estiver errado, ele não pode sair contaminando os produtos de mesmo nome.
      if (!p.ia_auto) prog.push({ nome:p.produto||"", ia:p.ingrediente_ativo||"" });
    }))));
    const pro = indiceIA(prog);
    return [
      { fonte:"Catálogo", ...cat },
      { fonte:"Estoque", ...est },
      { fonte:"Programação", ...pro },
    ];
  }
  function preencherIngredientesAtivos() {
    const mapas = mapasIA();
    if (mapas.every(m => m.size===0)) {
      setPreencherIAMsg({ erro:"Nenhuma fonte de consulta disponível. Importe o catálogo do Agrofit no Estoque de Insumos (📚 Catálogo de I.A.)." });
      setTimeout(()=>setPreencherIAMsg(null), 6000);
      return;
    }
    // Nada é gravado direto: monta a lista do que pretende preencher, com a fonte de cada um, e
    // mostra pra conferir antes. Ingrediente ativo errado é pior que campo vazio, então quem
    // decide sou eu, olhando produto por produto.
    // Quem não teve casamento seguro entra agrupado por nome (todas as posições onde aparece),
    // com até 3 sugestões parecidas do catálogo pra eu escolher em vez de digitar do zero.
    const propostas = [];
    const semMatch = new Map();
    Object.entries(data).forEach(([cultura, culture]) => (culture.categories||[]).forEach((cat, catIdx) => {
      if (cat.name==="Adubação" || cat.name==="Sementes") return;
      (cat.products||[]).forEach((p, prodIdx) => {
        if (!p.produto || (p.ingrediente_ativo||"").trim()) return;
        const achado = buscarIngredienteAtivo(p.produto, mapas);
        if (achado) { propostas.push({ cultura, catIdx, prodIdx, categoria:cat.name, produto:p.produto.trim(),
          ia:achado.ia, fonte:achado.fonte, marcado:true }); return; }
        const key = normalizarNome(p.produto);
        if (!semMatch.has(key)) semMatch.set(key, { key, produto:p.produto.trim(), instancias:[] });
        semMatch.get(key).instancias.push({ cultura, catIdx, prodIdx, categoria:cat.name });
      });
    }));
    const semCorrespondencia = [...semMatch.values()].map(entry => ({
      ...entry, sugestoes: sugerirDoCatalogo(entry.produto, catalogoIA),
    }));
    if (!propostas.length && !semCorrespondencia.length) {
      setPreencherIAMsg({ preenchidos:0, naoAchados:[] });
      setTimeout(()=>setPreencherIAMsg(null), 6000);
      return;
    }
    setPropostaIA({ propostas, semCorrespondencia });
  }
  // Aceita uma sugestão do catálogo pra um nome sem casamento seguro: leva TODAS as posições onde
  // esse nome aparece pra lista de propostas, já marcadas — some da lista de "sem
  // correspondência" e passa a valer pra revisão junto com o resto, antes de eu confirmar.
  function escolherSugestaoIA(key, sugestao) {
    setPropostaIA(pv => {
      if (!pv) return pv;
      const entry = pv.semCorrespondencia.find(e => e.key===key);
      if (!entry) return pv;
      const novas = entry.instancias.map(inst => ({
        cultura:inst.cultura, catIdx:inst.catIdx, prodIdx:inst.prodIdx, categoria:inst.categoria,
        produto:entry.produto, ia:sugestao.ia, fonte:`Sugestão (${sugestao.nome})`, marcado:true,
      }));
      return { ...pv, propostas:[...pv.propostas, ...novas], semCorrespondencia:pv.semCorrespondencia.filter(e=>e.key!==key) };
    });
  }
  function aplicarPropostaIA() {
    const escolhidas = (propostaIA?.propostas||[]).filter(x=>x.marcado);
    if (!escolhidas.length) { setPropostaIA(null); return; }
    salvarSnapshot(`Preencher I.A. (${escolhidas.length} produtos)`, fatiaProgAtual());
    const nd = JSON.parse(JSON.stringify(data));
    escolhidas.forEach(x => {
      const p = nd[x.cultura]?.categories?.[x.catIdx]?.products?.[x.prodIdx];
      // Confere que ainda é o mesmo produto daquela posição antes de escrever.
      if (!p || normalizarNome(p.produto) !== normalizarNome(x.produto)) return;
      p.ingrediente_ativo = x.ia;
      // Marca que veio do preenchimento automático: é o que permite desfazer só o que o botão
      // preencheu, sem encostar no que eu digitei à mão.
      p.ia_auto = true;
    });
    setData(nd);
    const naoAchados = (propostaIA?.semCorrespondencia||[]).map(e=>e.produto);
    setPreencherIAMsg({ preenchidos: escolhidas.length, naoAchados });
    setTimeout(()=>setPreencherIAMsg(null), 8000);
    setPropostaIA(null);
  }
  // Quantos I.A. da safra aberta vieram do botão (e não da minha mão) — habilita o "limpar".
  const iaAutomaticos = useMemo(() => {
    let n = 0;
    Object.values(data||{}).forEach(c => (c.categories||[]).forEach(cat => (cat.products||[]).forEach(p => {
      if (p.ia_auto && (p.ingrediente_ativo||"").trim()) n++;
    })));
    return n;
  }, [data]);
  // Desfaz o preenchimento automático: apaga só os I.A. marcados como automáticos, deixando
  // intactos os que eu digitei ou corrigi à mão.
  // Baixa o catálogo em planilha: o limpo (um produto por linha, pronto pra reimportar) ou só os
  // nomes conflitantes, que é uma lista curta e dá pra resolver na mão ou me mandar pra revisar.
  function exportarCatalogoIA(somenteConflitantes) {
    const linhas = catalogoIA.filter(i => somenteConflitantes ? i.amb : !i.amb)
      .sort((a,b)=>a.nome.localeCompare(b.nome))
      .map(i => somenteConflitantes
        ? { "Nome":i.nome, "Ingredientes Ativos em conflito":i.ia }
        : { "Nome":i.nome, "Ingrediente Ativo":i.ia });
    if (!linhas.length) return;
    const ws = XLSX.utils.json_to_sheet(linhas);
    ws['!cols'] = [{wch:38},{wch:70}];
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, somenteConflitantes ? "Conflitantes" : "Catálogo");
    XLSX.writeFile(wb, somenteConflitantes ? "Catalogo_IA_conflitantes.xlsx" : "Catalogo_IA_limpo.xlsx");
  }
  function limparIAAutomaticos(todos=false) {
    const alvo = todos
      ? "TODOS os ingredientes ativos desta safra (inclusive os que você digitou à mão)"
      : `os ${iaAutomaticos} ingrediente(s) ativo(s) preenchidos automaticamente (o que você digitou à mão não é tocado)`;
    if (!window.confirm(`Apagar ${alvo}?`)) return;
    salvarSnapshot(todos ? "Limpar todos os I.A." : "Limpar I.A. automáticos", fatiaProgAtual());
    const nd = JSON.parse(JSON.stringify(data));
    let limpos = 0;
    Object.values(nd).forEach(c => (c.categories||[]).forEach(cat => (cat.products||[]).forEach(p => {
      if (!(p.ingrediente_ativo||"").trim()) return;
      if (!todos && !p.ia_auto) return;
      p.ingrediente_ativo = ""; p.ia_auto = false; limpos++;
    })));
    setData(nd);
    setPreencherIAMsg({ limpos });
    setTimeout(()=>setPreencherIAMsg(null), 6000);
  }
  // Quantos produtos têm I.A. preenchido na safra aberta, marcado ou não. Os preenchidos pela
  // versão antiga do botão não têm a marca de automático, então a limpeza precisa de uma opção
  // que pegue tudo — senão não tem como desfazer aquele preenchimento errado.
  const iaPreenchidos = useMemo(() => {
    let n = 0;
    Object.values(data||{}).forEach(c => (c.categories||[]).forEach(cat => (cat.products||[]).forEach(p => {
      if ((p.ingrediente_ativo||"").trim()) n++;
    })));
    return n;
  }, [data]);
  // Lê a planilha de produtos e monta a prévia: cada linha vira {cultura, categoria, produto...},
  // com o motivo quando a linha não pode entrar (cultura ou categoria que não existem aqui, ou
  // produto que já está lançado naquela categoria).
  // Preço de referência pra produto que está sem: 1) preço médio pago em Compras (safra ativa; se
  // não tiver, a mais recente que tiver o produto), 2) preço de compra do mesmo produto em outra
  // cultura, 3) preço de referência do mesmo produto em outra cultura. Casa pelo nome do produto.
  function tabelaPrecoRef() {
    const compras = new Map();   // chave -> { safra -> {pago, qtd} }
    (comprasRecords||[]).forEach(r => {
      if (!r || !r.produto || !(r.quantidade > 0) || !(r.valorTotal > 0)) return;
      const k = chaveProduto(r.produto); if (!k) return;
      if (!compras.has(k)) compras.set(k, {});
      const g = compras.get(k); const sf = r.safra || "";
      g[sf] = g[sf] || { pago:0, qtd:0 }; g[sf].pago += r.valorTotal; g[sf].qtd += r.quantidade;
    });
    const ordemSafras = [safraAtiva, ...[...(safrasArquivadas||[])].reverse().map(a=>a&&a.nome)].filter(Boolean);
    const doProg = new Map(), refProg = new Map();
    [dataVerao, dataInverno].forEach(d => Object.values(d||{}).forEach(c => ((c&&c.categories)||[]).forEach(cat => ((cat&&cat.products)||[]).forEach(p => {
      const k = chaveProduto(p && p.produto); if (!k) return;
      if (p.preco_compra > 0 && !doProg.has(k)) doProg.set(k, p.preco_compra);
      if (p.preco_unit > 0 && !refProg.has(k)) refProg.set(k, p.preco_unit);
    }))));
    return nome => {
      const k = chaveProduto(nome); if (!k) return 0;
      const g = compras.get(k);
      if (g) {
        const sf = ordemSafras.find(x => g[x] && g[x].qtd > 0) || Object.keys(g).find(x => g[x].qtd > 0);
        if (sf != null && g[sf]) return Math.round(g[sf].pago / g[sf].qtd * 100) / 100;
      }
      return doProg.get(k) || refProg.get(k) || 0;
    };
  }
  // Preenche só quem está sem preço de referência, na cultura aberta. Nunca troca preço já digitado.
  function preencherPrecoRef() {
    const preco = tabelaPrecoRef();
    const alvo = data[activeCulture]; if (!alvo) return;
    let n = 0, semAchar = 0;
    const nova = { ...alvo, categories: (alvo.categories||[]).map(cat => ({ ...cat, products: (cat.products||[]).map(p => {
      if (!p || p.preco_unit > 0 || !p.produto) return p;
      const v = preco(p.produto);
      if (!(v > 0)) { semAchar++; return p; }
      n++; return { ...p, preco_unit: v };
    }) })) };
    if (n) { salvarSnapshot(`Preencher preço ref. (${activeCulture})`, fatiaProgAtual()); setData(d => ({ ...d, [activeCulture]: nova })); }
    window.alert(n ? `Preço de referência preenchido em ${n} produto(s) de ${activeCulture}.` + (semAchar ? `\n${semAchar} produto(s) ficaram sem: não achei esse nome em Compras nem em outra cultura.` : "")
                   : (semAchar ? `Não achei preço pra nenhum dos ${semAchar} produto(s) sem preço (nome não aparece em Compras nem em outra cultura).` : "Todos os produtos já têm preço de referência."));
  }
  const semPrecoRef = useMemo(() => ((data[activeCulture]?.categories)||[]).reduce((s,cat)=>s+((cat&&cat.products)||[]).filter(p=>p&&p.produto&&!(p.preco_unit>0)).length,0), [data, activeCulture]);
  // Categorias que a cultura deveria ter: as dela + as das outras culturas da safra, na ordem da
  // cultura mais completa. Cultura nova (ex.: Sorgo criado vazio pelo Plano) não tem nenhuma, e
  // sem isso a planilha não achava onde encaixar os produtos.
  function categoriasDaSafra(cultura) {
    const proprias = ((data[cultura]?.categories)||[]).map(c=>c.name);
    const ref = Object.values(data).map(c=>(c&&c.categories||[]).map(x=>x.name))
      .sort((a,b)=>b.length-a.length)[0] || [];
    const todas = [...proprias];
    // Cada categoria que falta entra logo depois da que vem antes dela na cultura de onde veio
    // (ex.: "TS" depois de "Sementes"), e não no fim da lista.
    [ref, ...Object.values(data).map(c=>(c&&c.categories||[]).map(x=>x.name))].forEach(lista => {
      lista.forEach((n, i) => {
        if (!n || todas.includes(n)) return;
        const antes = lista.slice(0, i).reverse().find(x => todas.includes(x));
        todas.splice(antes ? todas.indexOf(antes)+1 : 0, 0, n);
      });
    });
    return todas;
  }
  async function lerPlanilhaProgramacao(file) {
    try {
      const rows = await readSpreadsheetRows(file);
      const culturasApp = Object.keys(data);
      const linhas = rows.map(row => mapRowByAliases(row, ALIASES_PROG_PRODUTO)).map(m => {
        const produto = String(m.produto||"").trim();
        if (!produto) return null;
        const culturaTxt = String(m.cultura||"").trim();
        const cultura = culturaTxt
          ? (culturasApp.find(c => normalizarNome(c) === normalizarNome(culturaTxt))
             || culturasApp.find(c => normalizarNome(culturaTxt).startsWith(normalizarNome(c))))
          : activeCulture;
        const categorias = cultura ? categoriasDaSafra(cultura) : [];
        const categoria = cultura ? casarCategoriaProg(m.categoria, categorias) : null;
        const jaTem = cultura && categoria && (((data[cultura].categories||[]).find(c=>c.name===categoria)?.products)||[])
          .some(p => chaveProduto(p.produto) === chaveProduto(produto));
        const motivo = !cultura ? `cultura "${culturaTxt}" não existe aqui`
          : !categoria ? `categoria "${String(m.categoria||"").trim()||"(vazia)"}" não reconhecida`
          : jaTem ? MOTIVO_JA_EXISTE : "";
        return {
          cultura: cultura||culturaTxt, categoria: categoria||String(m.categoria||"").trim(), produto,
          ingrediente_ativo: String(m.ingredienteAtivo||"").trim(),
          dose: toNum(m.dose), kgHa: toNum(m.kgHa),
          area: toNum(m.area) || (cultura ? (data[cultura].area||0) : 0),
          qtd: toNum(m.qtd), unidade: String(m.unidade||"").trim(),
          fase: String(m.fase||"").trim(), obs: String(m.obs||"").trim(),
          preco: toNum(m.preco), motivo, marcado: !motivo,
        };
      }).filter(Boolean);
      if (!linhas.length) { setImportProgErro("⚠ Nenhuma linha reconhecida. A planilha precisa ter pelo menos a coluna Produto (e, de preferência, Cultura e Categoria)."); return; }
      setImportProgPreview(linhas);
      setImportProgErro("");
    } catch (err) { setImportProgErro("❌ Erro ao ler o arquivo: "+err.message); }
  }
  // Quantos produtos serão apagados se eu importar com "substituir" — as categorias que a
  // planilha traz, só nas culturas que ela traz.
  function contarSubstituidos() {
    const alvos = new Set((importProgPreview||[]).filter(l => l.marcado && !l.motivo || (l.marcado && l.motivo===MOTIVO_JA_EXISTE))
      .map(l => l.cultura+"||"+l.categoria));
    let n = 0;
    alvos.forEach(chave => {
      const [cult, cat] = chave.split("||");
      n += ((data[cult]?.categories||[]).find(c=>c.name===cat)?.products||[]).length;
    });
    return n;
  }
  function aplicarImportProgramacao() {
    const escolhidas = (importProgPreview||[]).filter(l => l.marcado && !linhaImportBloqueada(l));
    if (!escolhidas.length) return;
    salvarSnapshot(importProgSubstituir ? "Importar planilha (substituindo)" : "Importar planilha", fatiaProgAtual());
    const nd = JSON.parse(JSON.stringify(data));
    if (importProgSubstituir) {
      const alvos = new Set(escolhidas.map(l => l.cultura+"||"+l.categoria));
      alvos.forEach(chave => {
        const [cult, cat] = chave.split("||");
        const catObj = (nd[cult]?.categories||[]).find(c=>c.name===cat);
        if (catObj) catObj.products = [];
      });
    }
    let add = 0;
    // Cultura sem categorias (ou faltando alguma): cria as mesmas das outras culturas da safra,
    // na mesma ordem, antes de colocar os produtos.
    [...new Set(escolhidas.map(l=>l.cultura))].forEach(cult => {
      if (!nd[cult]) return;
      if (!Array.isArray(nd[cult].categories)) nd[cult].categories = [];
      const precisa = escolhidas.some(l => l.cultura===cult && !nd[cult].categories.find(c=>c.name===l.categoria));
      if (!precisa) return;
      const existentes = nd[cult].categories.map(c=>c.name);
      categoriasDaSafra(cult).forEach(n => { if (!existentes.includes(n)) nd[cult].categories.push({ name:n, products:[] }); });
    });
    const precoRef = tabelaPrecoRef();
    escolhidas.forEach(l => {
      const cat = (nd[l.cultura]?.categories||[]).find(c => c.name === l.categoria);
      if (!cat) return;
      if (!(l.preco > 0)) l = { ...l, preco: precoRef(l.produto) };   // sem preço na planilha: busca em Compras/outras culturas
      const isSem = l.categoria === "Sementes";
      cat.products.push({
        produto:l.produto, ingrediente_ativo:l.ingrediente_ativo, dose:l.dose, area:l.area,
        qtd:l.qtd, unidade:l.unidade || (isSem ? "bag" : "kg"), fase:l.fase, obs:l.obs,
        preco_unit:l.preco, preco_compra:null, fornecedor_compra:null, revenda:"", vencimento:"",
        ...(l.kgHa ? { kgHa:l.kgHa } : {}),
      });
      add++;
    });
    setData(nd);
    setShowImportProg(false); setImportProgPreview(null); setImportProgErro("");
    setPreencherIAMsg({ importados:add });
    setTimeout(()=>setPreencherIAMsg(null), 8000);
  }
  // Esvazia uma categoria inteira da cultura aberta — o caminho direto pra recomeçar uma
  // categoria do zero (ex: antes de trazer a programação pronta de outra fazenda).
  // Exporta a programação da safra aberta em planilha, com as MESMAS colunas que a importação
  // entende — é assim que a programação vai de uma fazenda pra outra nos dois sentidos.
  function exportarProgramacaoPlanilha() {
    const linhas = [];
    Object.entries(data).forEach(([cultura, c]) => (c.categories||[]).forEach(cat => (cat.products||[]).forEach(p => {
      if (!p.produto) return;
      linhas.push({
        "Cultura": cultura,
        "Categoria": cat.name,
        "Produto": p.produto,
        "Ingrediente Ativo": p.ingrediente_ativo||"",
        "Dose": p.dose||0,
        "Kg semente/ha": p.kgHa||"",
        "Área": p.area||0,
        "Qtd": p.qtd||0,
        "Unidade": p.unidade||"",
        "Fase": p.fase||"",
        "Obs": p.obs||"",
        "Preço": p.preco_compra>0 ? p.preco_compra : (p.preco_unit||0),
      });
    })));
    if (!linhas.length) { window.alert("Nenhum produto pra exportar nesta safra."); return; }
    const ws = XLSX.utils.json_to_sheet(linhas);
    ws['!cols'] = [{wch:10},{wch:26},{wch:30},{wch:30},{wch:9},{wch:13},{wch:10},{wch:9},{wch:9},{wch:16},{wch:24},{wch:12}];
    linhas.forEach((_,ri)=>{
      const preco = ws[XLSX.utils.encode_cell({r:ri+1,c:11})];
      if (preco) preco.z = 'R$ #,##0.00';
    });
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, "Programação");
    const temporada = appView==="prog_verao" ? "Verao" : "Inverno";
    // Nome do arquivo sem acento nem espaço: com caracteres fora do ASCII o navegador ignora o
    // nome sugerido e salva como "download".
    const safraSlug = safraAtiva.normalize("NFD").replace(/[̀-ͯ]/g,"").replace(/[^\w-]+/g,"_");
    XLSX.writeFile(wb, `Programacao_${temporada}_${safraSlug}.xlsx`);
  }
  function limparCategoria(catIdx) {
    const cat = data[activeCulture]?.categories?.[catIdx];
    const n = (cat?.products||[]).length;
    if (!n) return;
    if (!window.confirm(`Apagar os ${n} produto(s) de "${cat.name}" em ${activeCulture}?\n\nAs outras categorias e culturas não são tocadas.`)) return;
    salvarSnapshot(`Limpar ${cat.name} de ${activeCulture}`, fatiaProgAtual());
    setData(d => {
      const nd = JSON.parse(JSON.stringify(d));
      nd[activeCulture].categories[catIdx].products = [];
      return nd;
    });
  }
  // Muda a posição de um produto dentro da mesma categoria: depoisDe = índice do produto que vai
  // ficar logo acima dele, ou -1 pra ir pro topo. Só muda a ordem — dose, preço e contas iguais.
  function moverProduto(catIdx, de, depoisDe) {
    setData(d => {
      const nd = JSON.parse(JSON.stringify(d));
      const lista = nd[activeCulture].categories[catIdx].products;
      if (de < 0 || de >= lista.length || depoisDe === de) return d;
      const [item] = lista.splice(de, 1);
      const destino = depoisDe < de ? depoisDe + 1 : depoisDe;   // depois da remoção, quem estava abaixo sobe uma posição
      lista.splice(destino, 0, item);
      return nd;
    });
  }
  // Menu "↕" de cada produto: escolher "depois de X" leva o produto direto pra lá.
  function MenuMoverProduto({ catIdx, prodIdx, produtos, compacto }) {
    if (!produtos || produtos.length < 2) return null;
    return (
      <select value="" data-mover-produto="1" title="Mudar a posição deste produto na lista"
        onChange={e => { const v = e.target.value; if (v !== "") moverProduto(catIdx, prodIdx, Number(v)); }}
        style={compacto
          ? { width:24, height:22, padding:0, fontSize:13, border:"1px solid var(--t-bd-dddddd, #ddd)", borderRadius:4, background:"var(--t-bg-ffffff, #fff)", color:"var(--t-fg-666666, #666)", cursor:"pointer", textAlign:"center", textAlignLast:"center", appearance:"none", WebkitAppearance:"none", MozAppearance:"none" }
          : { padding:"3px 6px", fontSize:12, border:"1px solid var(--t-bd-dddddd, #ddd)", borderRadius:4, background:"var(--t-bg-ffffff, #fff)", color:"var(--t-fg-555555, #555)", cursor:"pointer" }}>
        <option value="">{compacto ? "↕" : "↕ Mover para…"}</option>
        {prodIdx > 0 && <option value={-1}>↑ para o topo</option>}
        {produtos.map((o, i) => (i === prodIdx || i === prodIdx - 1) ? null :
          <option key={i} value={i}>depois de {o.produto || "(sem nome)"}</option>)}
      </select>
    );
  }
  function deleteProduct(catIdx, prodIdx) {
    setData(d=>{ const nd=JSON.parse(JSON.stringify(d)); nd[activeCulture].categories[catIdx].products.splice(prodIdx,1); return nd; });
  }
  function addProduct(catIdx) {
    if (!newProd.produto.trim()) return;
    // Preço digitado ao adicionar manualmente é o preço já pago (preço de compra), não uma
    // referência — lança em preco_unit E preco_compra direto, já marcando como "comprado"
    // (mesma convenção usada em Compras/Fechar Cotação). Sem preço ainda (0), fica só como
    // referência pendente, sem marcar como comprado.
    const preco = parseFloat(newProd.preco_unit)||0;
    setData(d=>{ const nd=JSON.parse(JSON.stringify(d));
      nd[activeCulture].categories[catIdx].products.push({...newProd,
        dose:parseFloat(newProd.dose)||0, kgHa:parseFloat(newProd.kgHa)||0, area:parseFloat(newProd.area)||nd[activeCulture].area,
        qtd:0, preco_unit:preco, preco_compra:preco>0?preco:null, fornecedor_compra:null});
      return nd; });
    setNewProd({produto:"",dose:"",kgHa:"",area:"",fase:"",obs:"",preco_unit:"",ingrediente_ativo:"",revenda:"",vencimento:""});
    setAddingTo(null);
  }
  function addCategoria(nome) {
    if (!nome.trim()) return;
    setData(d=>{ const nd=JSON.parse(JSON.stringify(d));
      if (!Array.isArray(nd[activeCulture].categories)) nd[activeCulture].categories = [];
      if (!nd[activeCulture].categories.find(c=>c.name===nome))
        nd[activeCulture].categories.push({name:nome,products:[]});
      return nd; });
  }
  function updateOpCost(key, value) {
    setData(d=>{ const nd=JSON.parse(JSON.stringify(d)); nd[activeCulture].op_costs[key]=parseFloat(value)||0; return nd; });
  }
  function updateArea(value) {
    const novaArea = parseFloat(value)||0;
    setData(d=>{
      const nd=JSON.parse(JSON.stringify(d));
      const cultura = nd[activeCulture];
      cultura.area = novaArea;
      // Editar a área total no cabeçalho força a mesma área em TODOS os produtos de TODAS as
      // categorias (Adubação, Sementes, TS, Kit Sulco, Herbicidas, Foliares, Fungicidas,
      // Inseticidas, Óleos/Adjuvantes...) — mesmo os que já estavam com uma área diferente
      // (ex: aplicação em dobro ou parcial); esses precisam ser reajustados manualmente nesta
      // linha de novo depois, se for o caso.
      (cultura.categories||[]).forEach(cat => {
        (cat.products||[]).forEach(p => { p.area = novaArea; });
      });
      return nd;
    });
  }
  function updateKgSemente(value) {
    setData(d=>{ const nd=JSON.parse(JSON.stringify(d)); nd[activeCulture].kgSemente=parseFloat(value)||0; return nd; });
  }

  // ── Cotação helpers ──
  function handleCotLogin() {
    const val = loginInput.trim();
    if (val === ADMIN_PASSWORD) { setCotRole({type:"admin"}); setCotScreen("admin"); return; }
    const fns = getFornecedores(cotContext);
    const idx = fns.findIndex(f=>f.nome.toLowerCase()===val.toLowerCase()||(f.token&&f.token.toLowerCase()===val.toLowerCase()));
    if (idx>=0) {
      const fresh = getCotData(cotContext);
      setMyPrices(fresh[fns[idx].nome]||{});
      setCotRole({type:"fornecedor",name:fns[idx].nome,idx});
      setCotScreen("fornecedor");
      return;
    }
    setLoginError("Nome, token ou senha incorreta.");
  }
  function handleCotSave() {
    const fresh = {...getCotData(cotContext)};
    fresh[cotRole.name] = myPrices;
    setCotData(cotContext, fresh);
    setCotSaved(true);
    setTimeout(()=>setCotSaved(false),3000);
  }
  function handleCotLogout() { setCotScreen("login"); setLoginInput(""); setLoginError(""); }

  // ── Fechar cotação (lançar na programação) ──
  // Casa o produto da cotação com o da Programação pelo nome; se o nome comprado for
  // diferente do que está na Programação, cai para o casamento por ingrediente ativo
  // (mesmo princípio do sistema antigo). Em ambos os casos alimenta preco_unit, que é
  // o valor usado para gerar os custos — preco_compra fica só como referência visual.
  // Pra Sementes, também alimenta a Quantidade (qtd_total da Cotação) — sem isso o Total
  // (Quantidade × Preço) e o R$/ha da Programação ficavam zerados mesmo com o preço certo.
  function fecharCotacao(prodKey, fornecedores_qtds, precoMedio, nomeReal, iaReal, qtdTotal) {
    // fornecedores_qtds: [{nome, qtd, preco, venc}]
    const setD = cotContext?.safra==="verao" ? setDataVerao : setDataInverno;
    const vencLabels = getVencLabels(cotContext);
    const fornecedorLabel = fornecedores_qtds.map(f=>f.nome).join(" + ");
    const vencimentoLabel = [...new Set(fornecedores_qtds.map(f=>vencLabels[f.venc||"v1"]))].join(" + ");
    const iaKey = (iaReal||"").trim().toLowerCase();
    setD(d => {
      const nd = JSON.parse(JSON.stringify(d));
      Object.values(nd).forEach(culture => {
        (culture.categories||[]).forEach(cat => {
          (cat.products||[]).forEach(p => {
            const nomeMatch = mesmoProdutoQuaseIgual(chaveProduto(p.produto), chaveProduto(prodKey));
            const iaMatch = !nomeMatch && iaKey && (p.ingrediente_ativo||"").trim().toLowerCase() === iaKey;
            if (nomeMatch || iaMatch) {
              // Só o preço de COMPRA: o de referência (preco_unit) é o do ano anterior e fica
              // intacto, pra comparar se comprei mais caro ou mais barato.
              p.preco_compra = precoMedio;
              p.fornecedor_compra = fornecedorLabel;
              p.revenda = fornecedorLabel;
              p.vencimento = vencimentoLabel;
              if (nomeMatch && nomeReal) p.produto = nomeReal;
              if (iaReal) p.ingrediente_ativo = iaReal;
              if (cat.name === "Sementes" && qtdTotal!=null) p.qtd = qtdTotal;
            }
          });
        });
      });
      return nd;
    });
  }
  function abrirFecharCotacao() {
    const allPrices = getCotData(cotContext);
    const produtos = getProdutos(cotContext);
    const fornecedores = getFornecedores(cotContext);
    const vencAtivos = getVencAtivos(cotContext);
    const d = {};
    produtos.forEach(p => {
      const key = p.nome.toLowerCase();
      const vals = [];
      fornecedores.forEach(f => {
        const precos = allPrices[f.nome]||{};
        const entry = precos[key]||{};
        ["v1","v2"].filter(vk=>vencAtivos[vk]).forEach(vk => {
          const preco = entry[vk];
          if (preco>0) vals.push({nome:f.nome, venc:vk, preco:Number(preco), nomeComercial:entry.nomeComercial||"", obs:entry.obs||""});
        });
      });
      const melhor = vals.length ? vals.reduce((a,b)=>a.preco<b.preco?a:b) : null;
      // Se o fornecedor vencedor informou o nome comercial dele (útil quando o produto é
      // genérico e cada fornecedor vende com um nome diferente), pré-preenche com ele.
      d[key] = { nomeReal:(melhor&&melhor.nomeComercial) || p.nome, iaReal:p.ingrediente_ativo||"",
        splits: melhor ? [{nome:melhor.nome, venc:melhor.venc, qtd:100, preco:melhor.preco}] : [{nome:"", venc:"v1", qtd:100, preco:0}] };
    });
    setFecharDecisions(d);
    setShowFecharCotModal(true);
  }

  // ── Gerar Cotação (sincroniza Adubação/Sementes da Programação p/ as cotações editáveis) ──
  function mergeNovosProdutos(existentes, derivados) {
    const nomes = new Set(existentes.map(p=>chaveProduto(p.nome)));
    const novos = derivados.filter(p=>!nomes.has(chaveProduto(p.nome)));
    return novos.length ? [...existentes, ...novos] : existentes;
  }
  function gerarCotacao() {
    const safra = appView==="prog_verao" ? "verao" : "inv";
    const d = safra==="verao" ? dataVerao : dataInverno;
    const adubDerivado = derivarAdubacao(d);
    const semDerivado = derivarSementes(d);
    const insDerivado = derivarProdutos(d, true);
    const adubAtual = safra==="verao" ? cotAdubProdVerao : cotAdubProdInv;
    const semAtual = safra==="verao" ? cotSemProdVerao : cotSemProdInv;
    const insAtual = safra==="verao" ? cotInsumoProdVerao : cotInsumoProdInv;
    const adubMerged = mergeNovosProdutos(adubAtual, adubDerivado);
    const semMerged = mergeNovosProdutos(semAtual, semDerivado);
    const insMerged = mergeNovosProdutos(insAtual, insDerivado);
    (safra==="verao" ? setCotAdubProdVerao : setCotAdubProdInv)(adubMerged);
    (safra==="verao" ? setCotSemProdVerao : setCotSemProdInv)(semMerged);
    (safra==="verao" ? setCotInsumoProdVerao : setCotInsumoProdInv)(insMerged);
    let jaResolvidos = 0;
    Object.values(d).forEach(culture => (culture.categories||[]).forEach(cat => (cat.products||[]).forEach(p => {
      if (produtoJaResolvido(p)) jaResolvidos++;
    })));
    setGerarCotMsg({ adub: adubMerged.length-adubAtual.length, sem: semMerged.length-semAtual.length, ins: insMerged.length-insAtual.length, jaResolvidos });
    setTimeout(()=>setGerarCotMsg(null), 4000);
  }
  function gerarCotacaoSementesDoPlano(planData, isVerao) {
    const map = {};
    // Soja e feijão vão pra cotação do jeito que se compra: bags inteiros + sacos. Soma as
    // sementes da variedade em todos os lotes ANTES de dividir (dividir lote a lote arredondaria
    // os sacos pra cima várias vezes).
    const bagSaco = {};
    planData.forEach(row => {
      if (!row.variedade || !row.variedade.trim()) return;
      const qtd = calcQtdSementes(row);
      if (!qtd || qtd<=0) return;
      const key = row.variedade.trim().toLowerCase();
      const emb = embalagemBagSaco(row.cultura);
      if (emb) {
        const k2 = key + "|" + emb.bag + "|" + emb.saco;
        bagSaco[k2] = bagSaco[k2] || { nome:row.variedade.trim(), emb, sementes:0 };
        bagSaco[k2].sementes += sementesDaLinha(row);
        return;
      }
      const unidade = row.unidadeQtd || unidadePadraoSemente(row.cultura);
      if (map[key]) { map[key].qtd_total += qtd; }
      else { map[key] = { nome:row.variedade.trim(), unidade, qtd_total:qtd, categoria:"Sementes", preco_ref:0, ingrediente_ativo:"" }; }
    });
    const derivados = Object.values(map);
    Object.values(bagSaco).forEach(({ nome, emb, sementes }) => {
      const d = dividirEmBagsESacos(sementes, emb); if (!d) return;
      if (d.bags) derivados.push({ nome, unidade:"bag", qtd_total:d.bags, categoria:"Sementes", preco_ref:0, ingrediente_ativo:"" });
      if (d.sacos) derivados.push({ nome:`${nome} (saco ${fmtN(emb.saco/1000,0)} mil)`, unidade:"saco", qtd_total:d.sacos, categoria:"Sementes", preco_ref:0, ingrediente_ativo:"" });
    });
    const atual = isVerao ? cotSemProdVerao : cotSemProdInv;
    const merged = mergeNovosProdutos(atual, derivados);
    (isVerao ? setCotSemProdVerao : setCotSemProdInv)(merged);
    return merged.length - atual.length;
  }
  // Gera cotação de Adubação a partir da taxa média planejada por cultura (Planejamento de
  // Campo) — pra cotar os adubos ANTES de comprar, no início da safra, sem precisar já ter
  // nada lançado na Programação. Nome do produto base vem do texto do Planejamento (ex: "Yara
  // Basa"); KCl e Ureia entram com nome fixo, já que são sempre o mesmo produto. Quantidade em
  // toneladas (dose média × área), somada entre culturas que usem o mesmo produto.
  function gerarCotacaoAdubacaoDoPlano(medias, isVerao) {
    const map = {};
    function add(nome, qtdTon) {
      if (!nome || !(qtdTon>0)) return;
      const key = nome.trim().toLowerCase();
      if (map[key]) { map[key].qtd_total += qtdTon; }
      else { map[key] = { nome:nome.trim(), unidade:"TN", qtd_total:qtdTon, categoria:"Adubação", preco_ref:0, ingrediente_ativo:"" }; }
    }
    medias.filter(m => !normalizarNome(m.cultura).includes("semente")).forEach(({area, mediaAdub, mediaKcl, mediaNCob, nomeAdub}) => {
      add(nomeAdub, (mediaAdub/1000)*area);
      add("KCl", (mediaKcl/1000)*area);
      if (mediaNCob!=null) add("Ureia", (mediaNCob/1000)*area);
    });
    const derivados = Object.values(map);
    const atual = isVerao ? cotAdubProdVerao : cotAdubProdInv;
    const merged = mergeNovosProdutos(atual, derivados);
    (isVerao ? setCotAdubProdVerao : setCotAdubProdInv)(merged);
    return merged.length - atual.length;
  }

  // Manda a taxa média de Adubação/KCl/N-Cobertura calculada no Planejamento de Campo pra
  // Programação (Verão ou Inverno): dose (já em toneladas/ha) do 1º produto da categoria
  // "Adubação" recebe a média de Adubação, e o NOME desse produto é atualizado pro que estiver
  // escrito no Planejamento (ex: "Yara Basa"), substituindo um nome antigo que tenha ficado na
  // Programação (ex: "Map"); o produto cujo nome contém "kcl" recebe a média de KCl; no
  // Inverno, o produto cujo nome contém "ureia" recebe a média de N Cobertura.
  function enviarMediasParaProgramacao(medias, isVerao) {
    const dProg = isVerao ? dataVerao : dataInverno;
    const setD = isVerao ? setDataVerao : setDataInverno;
    const relatorio = [];
    const plano = [];
    // "Milho Semente" é uma cultura própria na Programação de Inverno (produção de semente, não
    // comercial) — não recebe a média calculada em cima do milho comercial.
    medias.filter(m => !normalizarNome(m.cultura).includes("semente")).forEach(({cultura, mediaAdub, mediaKcl, mediaNCob, nomeAdub}) => {
      const c = dProg[cultura];
      if (!c) { relatorio.push(`⚠ ${cultura}: cultura não encontrada na Programação.`); return; }
      const catIdx = (c.categories||[]).findIndex(cat=>cat.name==="Adubação");
      const cat = catIdx>=0 ? c.categories[catIdx] : null;
      if (!cat || !(cat.products||[]).length) { relatorio.push(`⚠ ${cultura}: categoria Adubação vazia ou não encontrada.`); return; }
      const item = { cultura, catIdx };
      const partes = [];
      const base = cat.products[0];
      item.baseIdx = 0;
      // Preço de adubo em Compras é sempre lançado por tonelada — a média calculada no
      // Planejamento (kg/ha) vai pra Programação já em toneladas/ha, e força a unidade do
      // produto pra "Tn", pra bater com o preço/ton lançado em Compras.
      item.baseDose = mediaAdub/1000;
      // O nome do produto base também vem do que está escrito no Planejamento (ex: "Yara Basa"),
      // substituindo um nome antigo que tenha sobrado na Programação (ex: "Map").
      const nomeFinal = nomeAdub && normalizarNome(nomeAdub)!==normalizarNome(base.produto) ? nomeAdub : base.produto;
      item.baseNome = nomeFinal;
      partes.push(`Adubação → ${nomeFinal} = ${fmtN(item.baseDose,3)}Tn`);
      const kclIdx = cat.products.findIndex(p=>normalizarNome(p.produto).includes("kcl"));
      if (kclIdx>=0) {
        item.kclIdx = kclIdx;
        item.kclDose = mediaKcl/1000;
        partes.push(`KCl → ${cat.products[kclIdx].produto} = ${fmtN(item.kclDose,3)}Tn`);
      }
      if (!isVerao && mediaNCob!=null) {
        const ureiaIdx = cat.products.findIndex(p=>normalizarNome(p.produto).includes("ureia"));
        if (ureiaIdx>=0) {
          item.ureiaIdx = ureiaIdx;
          item.ureiaDose = mediaNCob/1000;
          partes.push(`N Cobertura → ${cat.products[ureiaIdx].produto} = ${fmtN(item.ureiaDose,3)}Tn`);
        }
      }
      plano.push(item);
      relatorio.push(`✓ ${cultura}: ${partes.join(" · ")}`);
    });
    if (plano.length) {
      setD(d => {
        const nd = JSON.parse(JSON.stringify(d));
        plano.forEach(item => {
          const cat = nd[item.cultura].categories[item.catIdx];
          cat.products[item.baseIdx].dose = item.baseDose;
          cat.products[item.baseIdx].unidade = "Tn";
          cat.products[item.baseIdx].produto = item.baseNome;
          if (item.kclIdx!=null) { cat.products[item.kclIdx].dose = item.kclDose; cat.products[item.kclIdx].unidade = "Tn"; }
          if (item.ureiaIdx!=null) { cat.products[item.ureiaIdx].dose = item.ureiaDose; cat.products[item.ureiaIdx].unidade = "Tn"; }
        });
        return nd;
      });
    }
    return relatorio;
  }
  // Quais produtos da Programação uma pasta de Compras pode alimentar. O mesmo produto costuma
  // estar em várias culturas (Offroad na soja, no milho e no feijão) e a compra foi UMA só, então
  // a lista é por produto (chave normalizada), guardando em quais culturas ele aparece — é nessas
  // todas que o preço de compra entra depois.
  function candidatosProgramacaoPraCompras(categoriaCompra) {
    const d = categoriaCompra.includes("Verão") ? dataVerao : dataInverno;
    const isAdub = categoriaCompra.startsWith("Adubação");
    const isSem = categoriaCompra.startsWith("Sementes");
    const relevante = cat => isAdub ? cat.name === "Adubação"
      : isSem ? cat.name === "Sementes"
      : (cat.name !== "Adubação" && cat.name !== "Sementes");
    const porChave = new Map();
    Object.entries(d||{}).forEach(([cultura, c]) => (c.categories||[]).forEach(cat => {
      if (!relevante(cat)) return;
      (cat.products||[]).forEach(p => {
        const nome = (p.produto||"").trim();
        if (!nome) return;
        const chave = chaveProduto(nome);
        if (!porChave.has(chave)) porChave.set(chave, { chave, nome, ia:conjuntoIngredientes(p.ingrediente_ativo), iaBruto:(p.ingrediente_ativo||"").trim(),
          // Nome que É o próprio ingrediente ativo ("Diquat" com I.A. "Diquat") não é marca: é um
          // lugar guardado no planejamento pra um produto que ainda não foi escolhido. Como tem
          // muito genérico, o nome comercial de verdade só se sabe depois da compra — então esse
          // é o único caso em que a importação pode renomear o produto na Programação.
          placeholderIA: !!conjuntoIngredientes(p.ingrediente_ativo)
                      && conjuntoIngredientes(nome) === conjuntoIngredientes(p.ingrediente_ativo),
          unidade:"", culturas:[] });
        const alvo = porChave.get(chave);
        if (!alvo.culturas.includes(cultura)) alvo.culturas.push(cultura);
        // A unidade sai daqui já no vocabulário de Compras (a Programação escreve "Lt"/"Tn", Compras
        // usa "L"/"TN"). Serve pra importação não precisar adivinhar quilo ou litro quando a
        // planilha do grupo de compras vem sem coluna de unidade — que é o normal.
        // Fica a primeira encontrada: o mesmo produto em culturas diferentes usa a mesma unidade.
        if (!alvo.unidade && (p.unidade||"").trim()) alvo.unidade = unidadeCompraDaProgramacao(p.unidade);
        // Tamanhos diferentes no mesmo produto (50 ml num lugar, 100 ml noutro): não converte — avisa.
        // Só no Kit Sulco (inoculantes): nos outros produtos o Obs não é tamanho de dose.
        { const t = cat.name === "Kit Sulco" ? tamanhoDaDose(p.obs) : null;
          if (t && !alvo.doseConflito) {
            if (!alvo.tamanhoDose) alvo.tamanhoDose = t;
            else if (alvo.tamanhoDose.qtd !== t.qtd || alvo.tamanhoDose.unidade !== t.unidade) { alvo.doseConflito = `${alvo.tamanhoDose.texto} e ${t.texto}`; alvo.tamanhoDose = null; }
          } }
        // Fica o nome mais completo como rótulo, igual às outras telas fazem.
        if (nome.length > alvo.nome.length) alvo.nome = nome;
      });
    }));
    return [...porChave.values()].sort((a,b)=>a.nome.localeCompare(b.nome));
  }
  const candidatosImportCompra = useMemo(
    () => comprasCatSel ? candidatosProgramacaoPraCompras(comprasCatSel) : [],
    // eslint-disable-next-line
    [comprasCatSel, dataVerao, dataInverno]);
  // Leva o preço REALMENTE PAGO das compras importadas pros produtos da Programação que o usuário
  // vinculou na prévia. Só mexe em preco_compra — preco_unit é o preço de referência do ano
  // passado, que serve justamente pra comparar se comprou mais caro ou mais barato, e sobrescrever
  // isso apagaria a comparação.
  // Vários lançamentos do mesmo produto (notas diferentes) viram um preço médio ponderado pela
  // quantidade, não o preço da última linha lida.
  function levarComprasImportadasPraProgramacao(registros, categoriaCompra) {
    const porProduto = new Map();
    registros.forEach(r => {
      if (!r.vinculoChave || !r.quantidade) return;
      if (!porProduto.has(r.vinculoChave)) porProduto.set(r.vinculoChave, { totalPago:0, totalQtd:0, fornecedores:new Set(), vencimentos:new Set(), renomearPara:"", doseFator:null });
      const g = porProduto.get(r.vinculoChave);
      g.totalPago += r.valorTotal||0;
      g.totalQtd += r.quantidade||0;
      // Comprando duas marcas do mesmo ingrediente, fica a primeira como nome — renomear duas
      // vezes só deixaria o último arquivo lido mandar, sem ser mais certo que o outro.
      if (!g.renomearPara && r.renomearPara && !r.manterNome) g.renomearPara = r.renomearPara;
      if (!g.doseFator && r.doseFator) g.doseFator = r.doseFator;
      if ((r.fornecedor||"").trim()) g.fornecedores.add(r.fornecedor.trim());
      if ((r.obs||"").trim()) g.vencimentos.add(r.obs.trim());
    });
    if (!porProduto.size) return 0;
    const isVerao = categoriaCompra.includes("Verão");
    const setD = isVerao ? setDataVerao : setDataInverno;
    const isAdub = categoriaCompra.startsWith("Adubação");
    const isSem = categoriaCompra.startsWith("Sementes");
    const relevante = cat => isAdub ? cat.name === "Adubação"
      : isSem ? cat.name === "Sementes"
      : (cat.name !== "Adubação" && cat.name !== "Sementes");
    salvarSnapshot(`Importar compras — custo na Programação (${categoriaCompra})`,
      isVerao ? { prog_verao: dataVerao } : { prog_inv: dataInverno });
    let tocados = 0;
    setD(d => {
      const nd = JSON.parse(JSON.stringify(d));
      Object.values(nd).forEach(cultura => (cultura.categories||[]).forEach(cat => {
        if (!relevante(cat)) return;
        (cat.products||[]).forEach(p => {
          const g = porProduto.get(chaveProduto(p.produto||""));
          if (!g || !(g.totalQtd > 0)) return;
          // Arredonda: dividir em ponto flutuante devolve 244,99999999999997 pra R$ 245 redondos,
          // e esse número é o que alimenta todo o custo da safra daí pra frente.
          p.preco_compra = Math.round((g.totalPago/g.totalQtd)*1e6)/1e6;
          // Produto planejado só pelo ingrediente ativo passa a ter o nome comercial comprado.
          // O ingrediente ativo continua guardado no campo dele — é o que permite, no ano que vem,
          // reconhecer que este produto é o mesmo ainda que a marca mude de novo.
          if (g.renomearPara) {
            if (!(p.ingrediente_ativo||"").trim()) p.ingrediente_ativo = p.produto;
            p.produto = g.renomearPara;
          }
          // Concentração comprada diferente da planejada: corrige a dose (a quantidade acompanha).
          if (g.doseFator && p.dose > 0) {
            p.dose = Math.round(p.dose * g.doseFator.fator * 10000) / 10000;
            p.ingrediente_ativo = g.doseFator.ia || p.ingrediente_ativo;
          }
          if (g.fornecedores.size) p.revenda = [...g.fornecedores].join(" + ");
          if (g.vencimentos.size) p.vencimento = [...g.vencimentos].join(" + ");
          // Marca com o fornecedor de verdade (não "Compra manual"): é o que faz o lançamento
          // automático da Programação pular esse produto. Sem isso ele criaria uma SEGUNDA compra
          // em cima da que acabou de ser importada — e aqui os nomes são diferentes de propósito,
          // então a proteção que compara nome não pegaria.
          if (g.fornecedores.size) p.fornecedor_compra = [...g.fornecedores].join(" + ");
          tocados++;
        });
      }));
      return nd;
    });
    return tocados;
  }
  // Atualiza o preço de COMPRA da Programação a partir do que foi realmente pago em Compras —
  // soma o valor pago por produto e divide pela quantidade comprada. O preço de referência
  // (preco_unit) não é tocado: ele é o preço do ano anterior e serve pra comparar se comprei mais
  // caro ou mais barato. Pra Sementes, a
  // compra normalmente vem com o nome da variedade (ex: "TMG 7062"), não da cultura — então em
  // vez de casar produto por produto, classifica cada compra por cultura (classificarCulturaSemente,
  // a mesma classificação já usada na prévia "Média de preço de sementes por cultura" em Compras)
  // e agrupa o preço médio e a Quantidade total no(s) produto(s) de Sementes daquela cultura.
  // categoriaCompra: "Adubação Verão/Inverno", "Sementes Verão/Inverno" ou "Químicos Verão/Inverno".
  function atualizarCustoPorCategoria(categoriaCompra, safraCompra) {
    const isVerao = categoriaCompra.includes("Verão");
    const isAdub = categoriaCompra.startsWith("Adubação");
    const isSementes = categoriaCompra.startsWith("Sementes");
    const dAtual = isVerao ? dataVerao : dataInverno;
    const setD = isVerao ? setDataVerao : setDataInverno;
    // Filtra pela safra da pasta aberta, além da categoria: a pasta "Adubação Verão" existe em
    // toda safra, e sem esse filtro o preço médio misturava as notas da safra passada com as
    // desta — puxando o custo pra um preço de mercado que não é mais o vigente.
    const recs = comprasRecords.filter(r=>r.categoria===categoriaCompra && (!safraCompra || r.safra===safraCompra));
    const culturasComArea = isSementes ? Object.keys(dAtual).filter(c=>(dAtual[c]?.area||0)>0) : null;
    const grupos = {};
    recs.forEach(r=>{
      if (!r.quantidade) return;
      let key, label;
      if (isSementes) {
        const cultura = classificarCulturaSemente(r.produto, culturasComArea);
        if (!cultura) return;
        key = normalizarNome(cultura); label = cultura;
      } else {
        key = normalizarNome(r.produto);
        if (!key) return;
        label = r.produto.trim();
      }
      if (!grupos[key]) grupos[key] = { produto:label, totalPago:0, totalQtd:0, fornecedores:new Set(), vencimentos:new Set() };
      grupos[key].totalPago += r.valorTotal||0;
      grupos[key].totalQtd += r.quantidade||0;
      if (r.fornecedor) grupos[key].fornecedores.add(r.fornecedor);
      // "obs" do lançamento de Compras é onde o vencimento fica guardado (a própria tela de
      // Compras rotula essa coluna como "Vencimento") — não é uma observação livre separada.
      if ((r.obs||"").trim()) grupos[key].vencimentos.add(r.obs.trim());
    });
    // Arredonda o preço médio: dividir valor por quantidade em ponto flutuante devolve coisas como
    // 244,99999999999997 pra uma compra de R$ 245 redondos, e esse número é o que alimenta todo o
    // custo da Programação daí pra frente.
    const medias = Object.values(grupos).filter(g=>g.totalQtd>0)
      .map(g=>({...g, precoMedio: Math.round((g.totalPago/g.totalQtd)*1e6)/1e6}));
    if (!medias.length) return [];
    function procuraMatch(p, culturaNome) {
      if (isSementes) return medias.find(m => normalizarNome(m.produto)===normalizarNome(culturaNome));
      const nomeKey = chaveProduto(p.produto);
      const iaKey = normalizarNome(p.ingrediente_ativo);
      return medias.find(m => mesmoProdutoQuaseIgual(chaveProduto(m.produto), nomeKey)
        || (iaKey && normalizarNome(m.produto)===iaKey));
    }
    function relevante(cat) {
      return isAdub ? cat.name==="Adubação" : isSementes ? cat.name==="Sementes" : (cat.name!=="Adubação" && cat.name!=="Sementes");
    }
    // Calculado com o estado ATUAL (fora do setState) pra poder devolver o relatório de forma
    // síncrona — o updater do setState não roda de forma síncrona, então não dá pra confiar
    // num valor só preenchido lá dentro pra decidir o que devolver logo em seguida.
    salvarSnapshot(`Atualizar custo — ${categoriaCompra}`, isVerao ? { prog_verao: dataVerao } : { prog_inv: dataInverno });
    const atingidos = new Set();
    Object.entries(dAtual).forEach(([culturaNome, cultura]) => {
      (cultura.categories||[]).forEach(cat => {
        if (!relevante(cat)) return;
        (cat.products||[]).forEach(p => { const match = procuraMatch(p, culturaNome); if (match) atingidos.add(match.produto); });
      });
    });
    setD(d => {
      const nd = JSON.parse(JSON.stringify(d));
      Object.entries(nd).forEach(([culturaNome, cultura]) => {
        (cultura.categories||[]).forEach(cat => {
          if (!relevante(cat)) return;
          (cat.products||[]).forEach(p => {
            const match = procuraMatch(p, culturaNome);
            if (match) {
              // Só o preço de COMPRA. O de referência (preco_unit) é o preço do ano anterior, que
              // serve justamente pra comparar se comprei mais caro ou mais barato — sobrescrever
              // com o que acabei de pagar apagava a comparação e igualava os dois números.
              p.preco_compra = match.precoMedio;
              p.fornecedor_compra = "Compra manual";
              if (isSementes) p.qtd = match.totalQtd;
              if (match.fornecedores && match.fornecedores.size) p.revenda = [...match.fornecedores].join(" + ");
              // Só sobrescreve o vencimento quando a planilha trouxe algum — sem isso, um lote
              // de compra sem vencimento informado apagaria um vencimento já preenchido à mão.
              if (match.vencimentos && match.vencimentos.size) p.vencimento = [...match.vencimentos].join(" + ");
            }
          });
        });
      });
      return nd;
    });
    return medias.filter(m=>atingidos.has(m.produto));
  }

  // ── Safras ──
  function arquivarSafra() {
    const arquivo = {
      nome: safraAtiva,
      dataArquivamento: new Date().toLocaleDateString("pt-BR"),
      dataVerao: JSON.parse(JSON.stringify(dataVerao)),
      dataInverno: JSON.parse(JSON.stringify(dataInverno)),
      planVerao: JSON.parse(JSON.stringify(planVerao)),
      planSafrinha: JSON.parse(JSON.stringify(planSafrinha)),
      cotacoes: { cotVeraoAdub, cotVeraoIns, cotInvAdub, cotInvIns }
    };
    setSafrasArquivadas(prev => { const n=[...prev, arquivo]; saveLS(KEY_SAFRAS+"_arquivo",n); return n; });
  }
  function novaSafra(nomeSafra) {
    arquivarSafra();
    // Copia estrutura, zera preços comprados
    const copiaVerao = JSON.parse(JSON.stringify(dataVerao));
    const copiaInverno = JSON.parse(JSON.stringify(dataInverno));
    [copiaVerao,copiaInverno].forEach(d=>{
      Object.values(d).forEach(c=>{
        (c.categories||[]).forEach(cat=>{
          (cat.products||[]).forEach(p=>{ p.preco_compra=null; p.fornecedor_compra=null; });
        });
      });
    });
    setDataVerao(copiaVerao); setDataInverno(copiaInverno);
    setCotVeraoAdub({}); setCotVeraoIns({}); setCotInvAdub({}); setCotInvIns({});
    setCotVeraoSem({}); setCotInvSem({});
    setSafraAtiva(nomeSafra);
    saveLS(KEY_SAFRAS+"_ativa", nomeSafra);
    setShowSafrasModal(false);
  }
  // Corrige o nome da safra ativa (ex: erro de digitação) sem arquivar nada — atualiza também
  // a safra gravada nos lançamentos já feitos em Compras/Vendas/Colheita, pra não ficarem órfãos.
  function renomearSafraAtiva(novoNome) {
    const nome = novoNome.trim();
    if (!nome || nome===safraAtiva) return;
    const nomeAntigo = safraAtiva;
    setComprasRecords(rs => rs.map(r => r.safra===nomeAntigo ? {...r, safra:nome} : r));
    setVendasRecords(rs => rs.map(r => r.safra===nomeAntigo ? {...r, safra:nome} : r));
    setColheitaRecords(rs => rs.map(r => r.safra===nomeAntigo ? {...r, safra:nome} : r));
    setSafraAtiva(nome);
    saveLS(KEY_SAFRAS+"_ativa", nome);
  }
  // ── Backup (exportar/importar todos os dados) ──
  function montarPayloadBackup() {
    return {
      versao: "gcagro_backup_v1", dataExportacao: new Date().toISOString(),
      dataVerao, dataInverno, safraAtiva, safrasArquivadas,
      cotVeraoAdub, cotVeraoIns, cotVeraoSem, cotInvAdub, cotInvIns, cotInvSem, cotVencLabels, cotVencAtivos,
      cotAdubProdVerao, cotAdubProdInv, cotSemProdVerao, cotSemProdInv, cotInsumoProdVerao, cotInsumoProdInv,
      fornecedoresAdub, fornecedoresIns, sementesFornecedores,
      planVerao, planSafrinha, colheitaRecords, comprasRecords, vendasRecords, financeiroRecords,
      comissaoAdiant, comissaoRecords, gerenteNome, chuvaRecords, pecasRecords, insumosEstoqueRecords,
      areasRecords, ciclosRecords, notasFiscaisRecords, aplicacoesRecords, movimentacoesEstoqueRecords,
      // TS / Kit Sulco e as observações do Plano de Campo ficavam de fora — do arquivo baixado e das
      // cópias automáticas do servidor. O TS tem linhas e textos editados à mão que não dá pra
      // remontar da Programação; sem estar aqui, não havia de onde recuperar.
      tsVerao, tsSafrinha, planObsVerao, planObsVerao2, planObsSafrinha, planObsSafrinha2,
    };
  }
  function exportarBackup() {
    const blob = new Blob([JSON.stringify(montarPayloadBackup(),null,2)], {type:"application/json"});
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url; a.download = `gcagro_backup_${new Date().toLocaleDateString("pt-BR").replace(/\//g,"-")}.json`;
    a.click(); URL.revokeObjectURL(url);
    // Registra que hoje eu levei uma cópia pra fora do app — é isso que o lembrete acompanha.
    setUltimoDownloadBackup(new Date().toISOString());
  }
  // Cópia automática no servidor, uma vez por semana, ao abrir o app. Fica num espaço separado
  // (gcagro/backups/<data>), fora dos dados vivos — então um "limpar" errado não a alcança.
  // Um app de navegador não roda com a aba fechada: a cópia acontece na primeira vez que eu abrir
  // o GC Agro depois de passados os dias; por isso ela não substitui o arquivo baixado.
  // A conta dos dias é feita pela data da última cópia que está NO SERVIDOR, não por um marcador
  // de cada aparelho: senão o celular gravaria uma cópia mesmo com o computador tendo gravado
  // ontem, e as vagas se gastariam à toa. Assim, tanto faz por onde eu abrir o app.
  const copiaServidorFeita = useRef(false);
  useEffect(() => {
    if (copiaServidorFeita.current) return;
    if (!fbDb) return; // sem nuvem configurada, só o arquivo baixado protege
    copiaServidorFeita.current = true;
    const db = fbDb;
    // Lê só as chaves (as datas), não as cópias inteiras.
    db.ref("gcagro/backups").once("value").then(snap => {
      const datas = Object.keys(snap.val()||{}).sort();
      const maisRecente = datas.length ? datas[datas.length-1] : null;
      if (maisRecente) saveLS(KEY_ULTIMA_COPIA_FB, maisRecente);
      if (maisRecente && diasDesde(maisRecente) < DIAS_COPIA_AUTOMATICA) return null;
      const agora = new Date();
      const chave = agora.toISOString().slice(0,10);
      // As compras vão como estão NO SERVIDOR, não como estão neste aparelho: ao abrir, a lista
      // do aparelho pode ser a velha guardada, e a cópia sairia com compras faltando.
      return db.ref(PATH_COMPRAS).once("value").then(sc => {
        const payload = montarPayloadBackup();
        if (sc.exists()) payload.comprasRecords = sc.val();
        return db.ref("gcagro/backups/"+chave).set({ ...payload, gravadoEm: agora.toISOString() });
      })
        .then(() => {
          saveLS(KEY_ULTIMA_COPIA_FB, agora.toISOString());
          // Mantém só as últimas cópias, pra não crescer sem fim.
          const todas = [...new Set([...datas, chave])].sort();
          const sobrando = todas.slice(0, Math.max(0, todas.length - MAX_COPIAS_SERVIDOR));
          return Promise.all(sobrando.map(k => db.ref("gcagro/backups/"+k).remove()));
        });
    }).catch(()=>{ copiaServidorFeita.current = false; });
  }, []);
  function importarBackup(e) {
    const file = e.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = (ev) => {
      try {
        const b = JSON.parse(ev.target.result);
        if (b.dataVerao) setDataVerao(b.dataVerao);
        if (b.dataInverno) setDataInverno(b.dataInverno);
        if (b.safraAtiva) setSafraAtiva(b.safraAtiva);
        if (b.safrasArquivadas) setSafrasArquivadas(b.safrasArquivadas);
        if (b.cotVeraoAdub) setCotVeraoAdub(b.cotVeraoAdub);
        if (b.cotVeraoIns) setCotVeraoIns(b.cotVeraoIns);
        if (b.cotVeraoSem) setCotVeraoSem(b.cotVeraoSem);
        if (b.cotInvAdub) setCotInvAdub(b.cotInvAdub);
        if (b.cotInvIns) setCotInvIns(b.cotInvIns);
        if (b.cotInvSem) setCotInvSem(b.cotInvSem);
        if (b.cotVencLabels) setCotVencLabels(b.cotVencLabels);
        if (b.cotVencAtivos) setCotVencAtivos(b.cotVencAtivos);
        if (b.cotAdubProdVerao) setCotAdubProdVerao(b.cotAdubProdVerao);
        if (b.cotAdubProdInv) setCotAdubProdInv(b.cotAdubProdInv);
        if (b.cotSemProdVerao) setCotSemProdVerao(b.cotSemProdVerao);
        if (b.cotSemProdInv) setCotSemProdInv(b.cotSemProdInv);
        if (b.cotInsumoProdVerao) setCotInsumoProdVerao(b.cotInsumoProdVerao);
        if (b.cotInsumoProdInv) setCotInsumoProdInv(b.cotInsumoProdInv);
        if (b.fornecedoresAdub) setFornecedoresAdub(migrateFornecedores(b.fornecedoresAdub));
        if (b.fornecedoresIns) setFornecedoresIns(migrateFornecedores(b.fornecedoresIns));
        if (b.sementesFornecedores) setSementesFornecedores(migrateFornecedores(b.sementesFornecedores));
        if (b.planVerao) setPlanVerao(b.planVerao);
        if (b.planSafrinha) setPlanSafrinha(b.planSafrinha);
        if (b.colheitaRecords) setColheitaRecords(b.colheitaRecords);
        if (b.comprasRecords) { liberarApagarCompras(); setComprasRecords(b.comprasRecords); }
        if (b.vendasRecords) setVendasRecords(b.vendasRecords);
        if (b.financeiroRecords) setFinanceiroRecords(b.financeiroRecords);
        if (b.comissaoAdiant) setComissaoAdiant(b.comissaoAdiant);
        if (b.comissaoRecords) setComissaoRecords(b.comissaoRecords);
        if (b.gerenteNome) setGerenteNome(b.gerenteNome);
        if (b.chuvaRecords) setChuvaRecords(b.chuvaRecords);
        if (b.pecasRecords) setPecasRecords(b.pecasRecords);
        if (b.insumosEstoqueRecords) setInsumosEstoqueRecords(b.insumosEstoqueRecords);
        if (b.areasRecords) setAreasRecords(b.areasRecords);
        if (b.ciclosRecords) setCiclosRecords(b.ciclosRecords);
        if (b.notasFiscaisRecords) setNotasFiscaisRecords(b.notasFiscaisRecords);
        if (b.aplicacoesRecords) setAplicacoesRecords(b.aplicacoesRecords);
        if (b.movimentacoesEstoqueRecords) setMovimentacoesEstoqueRecords(b.movimentacoesEstoqueRecords);
        if (b.tsVerao) setTsVerao(b.tsVerao);
        if (b.tsSafrinha) setTsSafrinha(b.tsSafrinha);
        if (b.planObsVerao != null) setPlanObsVerao(b.planObsVerao);
        if (b.planObsVerao2 != null) setPlanObsVerao2(b.planObsVerao2);
        if (b.planObsSafrinha != null) setPlanObsSafrinha(b.planObsSafrinha);
        if (b.planObsSafrinha2 != null) setPlanObsSafrinha2(b.planObsSafrinha2);
        setBackupMsg({ok:true, texto:"✅ Backup restaurado com sucesso!"});
      } catch {
        setBackupMsg({ok:false, texto:"❌ Arquivo inválido."});
      }
      setTimeout(()=>setBackupMsg(null), 5000);
    };
    reader.readAsText(file);
    e.target.value = "";
  }

  // ── Totais ──
  const catTotals = useMemo(()=>(culture.categories||[]).map(cat=>(cat.products||[]).reduce((s,p)=>s+calcProdTotal(p,cat,culture),0)),[culture]);
  const insumoTotal = catTotals.reduce((a,b)=>a+b,0);
  // Cabeçalho: Insumos (sementes, TS, kit sulco, herbicidas, foliares, fungicidas, inseticidas,
  // óleos/adjuvantes) separado da Adubação.
  const adubacaoTotal = (culture.categories||[]).reduce((s,cat,i)=>/^aduba/i.test(String(cat&&cat.name||"").trim()) ? s+(catTotals[i]||0) : s, 0);
  const insumoSemAdubTotal = insumoTotal - adubacaoTotal;
  const opTotal = Object.values(culture.op_costs||{}).reduce((a,b)=>a+b,0);
  const totalHa = culture.area>0 ? insumoTotal/culture.area + opTotal : 0;

  const summaryVerao  = useMemo(()=>Object.entries(dataVerao).map(([name,c])=>{ const t=calcCultureTotals(c); return {name,area:areaResumoCultura(name,c,areasPlanoVerao),areaProg:Number(c.area)||0,ativo:c.ativo,...t,cats:(c.categories||[]).map(cat=>({name:cat.name,total:(cat.products||[]).reduce((s,p)=>s+calcProdTotal(p,cat,c),0)}))}; }),[dataVerao, areasPlanoVerao]);
  const summaryInverno = useMemo(()=>Object.entries(dataInverno).map(([name,c])=>{ const t=calcCultureTotals(c); return {name,area:areaResumoCultura(name,c,areasPlanoInverno),areaProg:Number(c.area)||0,ativo:c.ativo,...t,cats:(c.categories||[]).map(cat=>({name:cat.name,total:(cat.products||[]).reduce((s,p)=>s+calcProdTotal(p,cat,c),0)}))}; }),[dataInverno, areasPlanoInverno]);

  // ── Colheita: totais derivados ──
  const colheitaTotais = useMemo(() => {
    const recs = colheitaRecords.filter(r=>r.tipo===colheitaTipoTab);
    const totalArea = recs.reduce((s,r)=>s+r.areaHa,0);
    const totalSacas = recs.reduce((s,r)=>s+r.sacas,0);
    return { totalArea, totalSacas, media: totalArea>0 ? totalSacas/totalArea : 0 };
  }, [colheitaRecords, colheitaTipoTab]);

  const comprasTotais = useMemo(() => {
    const total = comprasRecords.reduce((s,r)=>s+r.valorTotal,0);
    const totalSafraAtiva = comprasRecords.filter(r=>r.safra===safraAtiva).reduce((s,r)=>s+r.valorTotal,0);
    const porSafra = {};
    comprasRecords.forEach(r => {
      if (!porSafra[r.safra]) porSafra[r.safra] = { safra:r.safra, total:0, quantidade:0 };
      porSafra[r.safra].total += r.valorTotal;
      porSafra[r.safra].quantidade += r.quantidade;
    });
    return { total, totalSafraAtiva, porSafra: Object.values(porSafra) };
  }, [comprasRecords, safraAtiva]);

  // A tela de Compras mostra só a safra atual. Compras de safras anteriores continuam
  // guardadas (e vão pro arquivo quando a safra é encerrada), mas não aparecem aqui.
  const comprasSafrasList = useMemo(() => {
    return [safraAtiva].map(safra => {
      const recs = comprasRecords.filter(r=>r.safra===safra);
      return { safra, total: recs.reduce((s,r)=>s+r.valorTotal,0), count: recs.length };
    }).sort((a,b)=> a.safra===safraAtiva ? -1 : b.safra===safraAtiva ? 1 : String(b.safra||"").localeCompare(String(a.safra||"")));
  }, [comprasRecords, safraAtiva]);

  const comprasCategoriasList = useMemo(() => {
    if (!comprasSafraSel) return [];
    const map = {};
    CATEGORIAS_COMPRA_PADRAO.forEach(cat => { map[cat] = { categoria:cat, total:0, count:0, aPagar:0 }; });
    comprasRecords.filter(r=>r.safra===comprasSafraSel).forEach(r => {
      const cat = r.categoria || "Outros";
      if (!map[cat]) map[cat] = { categoria:cat, total:0, count:0, aPagar:0 };
      map[cat].total += r.valorTotal;
      map[cat].count += 1;
      if (situacaoPagamentoCompra(r) === "apagar") map[cat].aPagar += r.valorTotal||0;
    });
    return Object.values(map).sort((a,b)=> b.count-a.count || a.categoria.localeCompare(b.categoria));
  }, [comprasRecords, comprasSafraSel]);

  const comprasRevendasList = useMemo(() => {
    if (!comprasSafraSel) return [];
    const map = {};
    comprasRecords.filter(r=>r.safra===comprasSafraSel).forEach(r => {
      revendasDoFornecedor(r.fornecedor).forEach(revenda => {
        if (!map[revenda]) map[revenda] = { revenda, total:0, count:0, aPagar:0 };
        map[revenda].total += r.valorTotal;
        map[revenda].count += 1;
        if (situacaoPagamentoCompra(r) === "apagar") map[revenda].aPagar += r.valorTotal||0;
      });
    });
    return Object.values(map).sort((a,b)=> b.total-a.total || a.revenda.localeCompare(b.revenda));
  }, [comprasRecords, comprasSafraSel]);

  const comprasRecordsFiltrados = useMemo(() => {
    if (!comprasSafraSel) return [];
    if (comprasModoNav==="vencimento") {
      if (!comprasVencSel) return [];
      return comprasRecords.filter(r=>r.safra===comprasSafraSel && chaveVencimentoCompra(r)===comprasVencSel)
        .sort((a,b)=>{ const da=parseDataBR(a.obs), db=parseDataBR(b.obs); return (da?da.getTime():0)-(db?db.getTime():0); });
    }
    if (comprasModoNav==="revenda") {
      if (!comprasRevendaSel) return [];
      return comprasRecords.filter(r=>r.safra===comprasSafraSel && revendasDoFornecedor(r.fornecedor).includes(comprasRevendaSel));
    }
    if (!comprasCatSel) return [];
    return comprasRecords.filter(r=>r.safra===comprasSafraSel && r.categoria===comprasCatSel);
  }, [comprasRecords, comprasSafraSel, comprasCatSel, comprasModoNav, comprasRevendaSel, comprasVencSel]);
  // Compras da safra agrupadas por mês de vencimento, com o que entra de vendas no mesmo mês —
  // pra casar os pagamentos com as vendas.
  const comprasVencimentosList = useMemo(() => {
    if (!comprasSafraSel) return [];
    const map = {};
    comprasRecords.filter(r=>r.safra===comprasSafraSel).forEach(r => {
      const k = chaveVencimentoCompra(r);
      map[k] = map[k] || { chave:k, total:0, count:0, receber:0, pago:0, aPagar:0 };
      map[k].total += r.valorTotal||0; map[k].count++;
      const sit = situacaoPagamentoCompra(r);
      if (sit === "pago") map[k].pago += r.valorTotal||0;
      else if (sit === "apagar") map[k].aPagar += r.valorTotal||0;
    });
    const numV = x => typeof x === "number" ? x : parseNumBR(x);
    vendasRecords.forEach(v => {
      const p = parseDataFlexivel(v.dataPagamento); if (!p) return;
      const k = `${p.y}-${String(p.m).padStart(2,"0")}`;
      // Mês só com venda (sem compra vencendo) também ganha cartão — senão a venda sumia: era o
      // caso da soja de março, do milho de fevereiro e do sorgo de agosto/setembro.
      map[k] = map[k] || { chave:k, total:0, count:0, receber:0, pago:0, aPagar:0 };
      map[k].receber += numV(v.qtd)*numV(v.preco); (map[k].vendas = map[k].vendas || []).push(v);
    });
    const ordem = k => k==="pago" ? "0000" : k==="sem" ? "9999" : k;
    return Object.values(map).sort((a,b)=>ordem(a.chave).localeCompare(ordem(b.chave)));
  }, [comprasRecords, comprasSafraSel, vendasRecords]);

  // Compras que não têm produto correspondente na Programação — é o que eu preciso cadastrar lá
  // pra essa compra entrar no custo da lavoura. Calculado AO VIVO, não gravado no lançamento: no
  // dia em que o produto for cadastrado, a marca some sozinha, sem precisar reimportar nada.
  // Fica de fora Sementes, onde a compra vem com o nome da variedade ("TMG 7062") e a Programação
  // tem o nome da cultura ("SEMENTE SOJA") — ali nada casaria por nome e tudo seria acusado à toa.
  const comprasForaDaProgramacao = useMemo(() => {
    const fora = new Set();
    if (!comprasCatSel || comprasCatSel.startsWith("Sementes")) return fora;
    comprasRecordsFiltrados.forEach(r => {
      if (r.origemProg || r.vinculoChave) return;   // veio de lá, ou já foi vinculado na importação
      if (!(r.produto||"").trim()) return;
      if (!casarCompraNaProgramacao(r.produto, "", candidatosImportCompra)) fora.add(r.id);
    });
    return fora;
  }, [comprasRecordsFiltrados, candidatosImportCompra, comprasCatSel]);

  // Média de preço de sementes por cultura (Soja, Milho...) dentro da safra/categoria "Sementes
  // Verão"/"Sementes Inverno" aberta em Compras — mesma classificação usada por "Atualizar Custo
  // na Programação", só que aqui é só uma prévia (não grava nada). A pasta já vem separada por
  // temporada (igual Adubação/Químicos), então a temporada é lida do nome da categoria aberta.
  const mediasSementesPorCultura = useMemo(() => {
    if (!comprasCatSel || !comprasCatSel.startsWith("Sementes") || !comprasSafraSel) return [];
    const recs = comprasRecords.filter(r=>r.safra===comprasSafraSel && r.categoria===comprasCatSel);
    const isVerao = comprasCatSel.includes("Verão");
    const label = isVerao ? "Verão" : "Inverno";
    const dProg = isVerao ? dataVerao : dataInverno;
    const culturas = Object.keys(dProg).filter(c=>(dProg[c]?.area||0)>0);
    if (!culturas.length) return [];
    const porCultura = {};
    culturas.forEach(c=>{porCultura[c]=0;});
    recs.forEach(r=>{
      const cultura = classificarCulturaSemente(r.produto, culturas);
      if (cultura) porCultura[cultura] += (r.valorTotal||0);
    });
    const linhas = [];
    culturas.forEach(cultura=>{
      const areaTotal = areaSementesCultura(cultura, dProg);
      const totalPago = porCultura[cultura];
      if (!areaTotal || !totalPago) return;
      linhas.push({ label, cultura, totalPago, areaTotal, precoMedio: totalPago/areaTotal });
    });
    return linhas;
  }, [comprasCatSel, comprasSafraSel, comprasRecords, dataVerao, dataInverno]);

  // Exporta a lista de Compras da pasta aberta (safra + categoria) como planilha .xlsx — pra
  // imprimir e entregar em mãos pra quem confere a entrega (ex.: sementes chegando na fazenda),
  // sem o resto da tela (filtros, abas, o painel de "Média de preço de sementes por cultura" —
  // esse é um resumo pra análise interna, não faz parte do que se confere na entrega).
  // Mesma linha visual da planilha de Cotação: cabeçalho colorido, zebra, números formatados.
  function exportarComprasPlanilha() {
    if (!comprasCatSel) return;
    const ehSementes = comprasCatSel.startsWith("Sementes");
    const COLS = ehSementes
      ? ["Data Compra","Produto","Tratamento de Sementes","Unidade","Quantidade","Preço Unit.","Total","Fornecedor","Vencimento"]
      : ["Data Compra","Produto","Unidade","Quantidade","Preço Unit.","Total","Fornecedor","Vencimento"];
    const linhasOrdenadas = [...comprasRecordsFiltrados].sort((a,b)=>a.produto.localeCompare(b.produto));
    const titulo = `GC AGRO — COMPRAS · ${comprasCatSel.toUpperCase()}`;
    const subtitulo = `Safra ${comprasSafraSel} · ${linhasOrdenadas.length} lançamento(s) · gerada em ${new Date().toLocaleDateString("pt-BR")}`;

    const aoa = [[titulo],[subtitulo],[],COLS,
      ...linhasOrdenadas.map(r => ehSementes
        ? [r.data||"", r.produto, r.tratamento||"", r.unidade, r.quantidade, r.precoUnitario, r.valorTotal, r.fornecedor||"", r.obs||""]
        : [r.data||"", r.produto, r.unidade, r.quantidade, r.precoUnitario, r.valorTotal, r.fornecedor||"", r.obs||""])];
    const ws = XLSX.utils.aoa_to_sheet(aoa);
    const LIN_CAB = 3;   // 0-based: título, subtítulo, linha vazia
    const ultima = LIN_CAB + linhasOrdenadas.length;
    const cel = (r,c) => XLSX.utils.encode_cell({r,c});
    const COL_PRECO = COLS.indexOf("Preço Unit."), COL_TOTAL = COLS.indexOf("Total"), COL_QTD = COLS.indexOf("Quantidade");

    ws["!merges"] = [0,1].map(r => ({ s:{r,c:0}, e:{r,c:COLS.length-1} }));
    ws["!cols"] = ehSementes
      ? [{wch:12},{wch:30},{wch:22},{wch:9},{wch:12},{wch:12},{wch:13},{wch:20},{wch:14}]
      : [{wch:12},{wch:30},{wch:9},{wch:12},{wch:12},{wch:13},{wch:20},{wch:14}];
    ws["!rows"] = [{hpt:26},{hpt:17},{hpt:6}];
    ws["!autofilter"] = { ref:`${cel(LIN_CAB,0)}:${cel(ultima,COLS.length-1)}` };

    ws[cel(0,0)].s = { fill:{patternType:"solid",fgColor:{rgb:XLS_VERDE_ESC}},
      font:{bold:true,sz:15,color:{rgb:"FFFFFF"}}, alignment:{horizontal:"center",vertical:"center"} };
    ws[cel(1,0)].s = { fill:{patternType:"solid",fgColor:{rgb:XLS_VERDE}},
      font:{sz:10,color:{rgb:"D7EBD9"}}, alignment:{horizontal:"center",vertical:"center"} };
    COLS.forEach((_,c) => {
      ws[cel(LIN_CAB,c)].s = { fill:{patternType:"solid",fgColor:{rgb:XLS_VERDE}},
        font:{bold:true,sz:11,color:{rgb:"FFFFFF"}}, border:xlsBordas(),
        alignment:{horizontal:"center",vertical:"center",wrapText:true} };
    });
    linhasOrdenadas.forEach((_,i) => {
      const r = LIN_CAB + 1 + i;
      const zebra = i % 2 ? "F7F9F7" : "FFFFFF";
      COLS.forEach((_,c) => {
        const k = cel(r,c);
        if (!ws[k]) ws[k] = {t:"s", v:""};
        ws[k].s = { fill:{patternType:"solid",fgColor:{rgb:zebra}}, font:{sz:10,color:{rgb:"222222"}},
          border:xlsBordas(), alignment:{ horizontal: c===1 ? "left" : (c>=2 && c<=5 ? "right" : "left"),
                                          vertical:"center", wrapText: c===1 } };
        if (c===COL_QTD) ws[k].z = "#,##0.0";
        if (c===COL_PRECO || c===COL_TOTAL) ws[k].z = "R$ #,##0.00";
      });
    });
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, comprasCatSel.slice(0,31));
    XLSX.writeFile(wb, `Compras_${comprasCatSel}_${comprasSafraSel}`.replace(/[\/\\]/g,"-")+".xlsx");
  }

  const refInsumosSafraAtiva = useMemo(() => {
    const verao = summaryVerao.filter(c=>c.ativo).reduce((s,c)=>s+c.insumos,0);
    const inverno = summaryInverno.filter(c=>c.ativo).reduce((s,c)=>s+c.insumos,0);
    return verao + inverno;
  }, [summaryVerao, summaryInverno]);

  // ── Import handlers ──
  function handleImportColheita(file) {
    importSpreadsheet(file, ALIASES_COLHEITA, m=>buildColheitaRecord(m, safraAtiva, resolveLote), setColheitaRecords,
      txt=>{ setImportMsg({modulo:"colheita",texto:txt}); setTimeout(()=>setImportMsg(null),6000); });
  }

  // Importa de uma vez todos os lotes do Planejamento (da safra Verão ou Inverno, conforme a aba
  // ativa em Colheita) que ainda não têm registro de colheita nesta safra — sem precisar
  // selecionar lote por lote. Fica só faltando preencher Data, Sacas, PMG e Umidade.
  function importarTodosLotesPlanejamento() {
    const jaTem = new Set(colheitaRecords.filter(r=>r.safra===safraAtiva && r.tipo===colheitaTipoTab).map(r=>r.loteId));
    const planData = colheitaTipoTab==="verao" ? planVerao : planSafrinha;
    const todos = planData.filter(l=>l.lote && l.lote.trim() && !jaTem.has(l.id));
    if (!todos.length) return;
    const novos = todos.map(lote => ({ id:newId(), safra:safraAtiva, tipo:colheitaTipoTab, loteId:lote.id, lote:lote.lote,
      cultura:lote.cultura, variedade:lote.variedade||"", populacao:lote.populacao||0, dataPlantio:lote.dataPlantio||"", previsaoColheita:lote.previsaoColheita,
      data:"", areaHa:lote.area||0, sacas:0, umidade:0, pmg:0, obs:"" }));
    setColheitaRecords(rs => [...rs, ...novos]);
  }

  // ── Add/delete manuais ──
  function submitColheita() {
    const lote = lotesDisponiveis.find(l => l.id === newColheita.loteId);
    if (!lote) return;
    addRecord(setColheitaRecords, { safra:safraAtiva, tipo:newColheita.tipo, loteId:lote.id, lote:lote.lote,
      cultura:lote.cultura, variedade:lote.variedade||"", populacao:lote.populacao||0, dataPlantio:lote.dataPlantio||"", previsaoColheita:lote.previsaoColheita,
      data:newColheita.data.trim(), areaHa:parseFloat(newColheita.areaHa)||lote.area, sacas:parseFloat(newColheita.sacas)||0,
      umidade:parseFloat(newColheita.umidade)||0, pmg:parseFloat(newColheita.pmg)||0, obs:newColheita.obs.trim() });
    setNewColheita({tipo:newColheita.tipo,loteId:"",data:"",areaHa:"",sacas:"",umidade:"",pmg:"",obs:""});
    setAddingColheita(false);
  }
  function submitVenda() {
    const faltando = [];
    if (!newVenda.qtd) faltando.push("Qtd.");
    if (!newVenda.comprador.trim()) faltando.push("Comprador");
    if (faltando.length) { setVendaSubmitError(`Preencha ${faltando.join(" e ")} para adicionar a venda.`); return; }
    addRecord(setVendasRecords, { cultura:newVenda.cultura, safra:newVenda.safra.trim()||safraAtiva,
      qtd:parseFloat(newVenda.qtd)||0, unidade:newVenda.unidade, preco:parseFloat(newVenda.preco)||0,
      comprador:newVenda.comprador.trim(), dataEntrega:newVenda.dataEntrega.trim(), dataPagamento:newVenda.dataPagamento.trim(),
      obs:newVenda.obs.trim() });
    setNewVenda({cultura:"Soja",safra:"",qtd:"",unidade:"sc",preco:"",comprador:"",dataEntrega:"",dataPagamento:"",obs:""});
    setVendaSubmitError("");
    setAddingVenda(false);
  }
  function submitOperacao() {
    const faltando = [];
    if (!newOperacao.ativo.trim()) faltando.push("Ativo");
    if (!newOperacao.contraparte.trim()) faltando.push("Contraparte");
    if (faltando.length) { setFinanceiroSubmitError(`Preencha ${faltando.join(" e ")} para adicionar a operação.`); return; }
    const rec = { tipo:newOperacao.tipo, ativo:newOperacao.ativo.trim(), contraparte:newOperacao.contraparte.trim(),
      data:newOperacao.data.trim(), vencimento:newOperacao.vencimento.trim(),
      quantidade:parseFloat(newOperacao.quantidade)||0, unidade:newOperacao.unidade,
      preco:parseFloat(newOperacao.preco)||0, strike2:parseFloat(newOperacao.strike2)||0, strike3:parseFloat(newOperacao.strike3)||0,
      premio:parseFloat(newOperacao.premio)||0, dataSaida:newOperacao.dataSaida.trim(), precoSaida:parseFloat(newOperacao.precoSaida)||0,
      status:newOperacao.status, resultado:parseFloat(newOperacao.resultado)||0, obs:newOperacao.obs.trim() };
    if (rec.precoSaida) rec.resultado = calcResultadoOperacao(rec);
    addRecord(setFinanceiroRecords, rec);
    setNewOperacao({tipo:newOperacao.tipo,ativo:"",contraparte:"",data:"",vencimento:"",quantidade:"",unidade:newOperacao.unidade,preco:"",strike2:"",strike3:"",premio:"",dataSaida:"",precoSaida:"",status:"Aberta",resultado:"",obs:""});
    setFinanceiroSubmitError("");
    setAddingOperacao(false);
  }
  // Atualiza o preço de referência de uma operação já lançada e recalcula o Resultado
  // automaticamente a partir dele (strikes + prêmio já lançados na operação).
  function updatePrecoSaidaEComputar(id, val) {
    setFinanceiroRecords(rs => rs.map(r => {
      if (r.id !== id) return r;
      const atualizado = { ...r, precoSaida: parseNumBR(val) };
      return { ...atualizado, resultado: calcResultadoOperacao(atualizado) };
    }));
  }
  function submitAdiant() {
    if (!newAdiant.data.trim() || !newAdiant.valor) { setComissaoSubmitError("Preencha Data e Valor para adicionar o adiantamento."); return; }
    addRecord(setComissaoAdiant, { safra:comissaoSafraSel, data:newAdiant.data.trim(), valor:parseFloat(newAdiant.valor)||0, obs:newAdiant.obs.trim() });
    setNewAdiant({data:"",valor:"",obs:""});
    setComissaoSubmitError("");
    setAddingAdiant(false);
  }
  function submitComissaoItem() {
    if (!newComissaoItem.produto.trim()) { setComissaoSubmitError("Preencha o Produto para adicionar a comissão."); return; }
    const qtd = parseNumBR(newComissaoItem.qtd)||0;
    const precoUnit = parseNumBR(newComissaoItem.precoUnit)||0;
    const total = (qtd>0 && precoUnit>0) ? qtd*precoUnit : (parseNumBR(newComissaoItem.total)||0);
    addRecord(setComissaoRecords, { safra:comissaoSafraSel, produto:newComissaoItem.produto.trim(), qtd, precoUnit, total, obs:newComissaoItem.obs.trim() });
    setNewComissaoItem({produto:"",qtd:"",precoUnit:"",total:"",obs:""});
    setComissaoSubmitError("");
    setAddingComissaoItem(false);
  }
  // Edita Qtd. ou Preço Unit. de uma comissão já lançada e recalcula o Total junto — antes só
  // calculava o total na hora de criar a linha, então editar depois não atualizava o total.
  function updateComissaoQtdPreco(id, field, value) {
    setComissaoRecords(rs => rs.map(r => {
      if (r.id !== id) return r;
      const novo = { ...r, [field]: parseNumBR(value) };
      if (novo.qtd>0 && novo.precoUnit>0) novo.total = novo.qtd*novo.precoUnit;
      return novo;
    }));
  }
  // Fim de safra das comissões (normalmente setembro, depois da última comissão): a pasta atual
  // fica guardada como está, e abre a próxima já com os mesmos produtos (Soja, Milho...) e o mesmo
  // preço por saca, quantidade e total zerados — pra ir anotando adiantamentos e comissões.
  // Desfaz o "zerar" da versão de 29/10: a linha de comissão "Saldo transferido para X" (com a obs
  // "débito levado para X em ...") foi criada só por aquela versão pra fechar a safra antiga em
  // zero — mas o certo é a safra antiga continuar mostrando o saldo devedor. Sai sozinha.
  useEffect(() => {
    const ehLinhaDeZerar = c => /^saldo transferido para /i.test(c.produto||"") && /^débito levado para /i.test(c.obs||"");
    if (comissaoRecords.some(ehLinhaDeZerar)) setComissaoRecords(rs => rs.filter(c => !ehLinhaDeZerar(c)));
  }, [comissaoRecords]);
  function abrirProximaSafraComissao(safraAtual) {
    const sugestao = String(safraAtual).replace(/(\d{2,4})\s*\/\s*(\d{2,4})/, (t, a, b) => `${+a + 1}/${String(+b + 1).padStart(b.length, "0")}`);
    const itens = comissaoRecords.filter(c => c.safra === safraAtual);
    const produtos = [...new Map(itens.filter(c => (c.produto||"").trim()).map(c => [normalizarNome(c.produto), c])).values()];
    const nome = window.prompt(
      `Abrir a próxima safra de comissões?\n\nA safra ${safraAtual} fica guardada como está, com o saldo dela (nada é apagado).\n\n` +
      (produtos.length ? `A nova pasta já começa com os mesmos produtos (${produtos.map(c => c.produto).join(", ")}), com o mesmo preço por saca e quantidade zerada.\n\n` : "") +
      `Nome da nova safra:`, sugestao === safraAtual ? "" : sugestao);
    if (nome == null) return;
    const novo = nome.trim();
    if (!novo) return;
    // A pasta nova pode já existir (criada antes pelo "+ Nova pasta de safra"): aí não cria as
    // linhas de produto de novo, mas ainda leva os adiantamentos de outubro e o saldo. Só não
    // carrega duas vezes — se a safra antiga já tem a linha de "saldo transferido", para.
    const jaExiste = comissaoRecords.some(c => c.safra === novo) || comissaoAdiant.some(a => a.safra === novo);
    // Já levado antes: a safra nova já tem o adiantamento "Saldo devedor trazido da safra <antiga>"
    // (ou, da versão de 29/10, a antiga tem a linha "Saldo transferido para <nova>").
    const jaTransferiu = comissaoAdiant.some(a => a.safra === novo && normalizarNome(a.obs).startsWith(normalizarNome(`Saldo devedor trazido da safra ${safraAtual}`)))
      || itens.some(c => /^saldo transferido para /i.test(c.produto||"") && normalizarNome(c.produto).endsWith(normalizarNome(novo)));
    if (jaTransferiu) { window.alert(`O saldo da ${safraAtual} já foi levado para a ${novo} antes — não levo de novo. Abrindo a ${novo}.`); setComissaoSafraSel(novo); return; }
    if (jaExiste && !window.confirm(`A safra ${novo} já existe em Comissões.\n\nLevar para ela o resultado final da ${safraAtual} (saldo negativo e adiantamentos de outubro em diante)?`)) { setComissaoSafraSel(novo); return; }

    // Adiantamento feito a partir de outubro (a última comissão sai em setembro) já é da safra
    // nova: o ano de corte é o primeiro ano do nome da nova safra (26/27 → 01/10/2026).
    const anoNovo = (() => { const mm = /(\d{2,4})\s*\//.exec(novo); if (!mm) return null; const a = +mm[1]; return a < 100 ? 2000 + a : a; })();
    const corte = anoNovo ? new Date(anoNovo, 9, 1) : null;
    const dataAd = a => { const p = parseDataFlexivel(a.data); return p ? new Date(p.y, p.m - 1, p.d) : null; };
    const adiantsVelhos = comissaoAdiant.filter(a => a.safra === safraAtual);
    const candidatos = corte ? adiantsVelhos.filter(a => { const d = dataAd(a); return d && d >= corte; }) : [];
    let moverIds = new Set();
    if (candidatos.length) {
      const lista = candidatos.map(a => `• ${a.data} — ${fmt(a.valor)}${a.obs ? " (" + a.obs + ")" : ""}`).join("\n");
      if (window.confirm(`Estes adiantamentos são de ${corte.toLocaleDateString("pt-BR")} em diante — passar para a safra ${novo}?\n\n${lista}\n\nOK = passar para ${novo} · Cancelar = deixar em ${safraAtual}`))
        moverIds = new Set(candidatos.map(a => a.id));
    }

    // Saldo da safra que fecha, já sem os adiantamentos que foram pra nova. Negativo = o gerente
    // recebeu adiantado mais do que a comissão: esse débito vai pra safra nova como adiantamento.
    // A safra antiga CONTINUA mostrando o saldo devedor (é assim que as safras anteriores ficam
    // registradas: 24/25 com −90.759,81, e o mesmo valor entrando como adiantamento na 25/26).
    const comissaoVelha = itens.reduce((s, c) => s + (c.total || 0), 0);
    const adiantadoVelho = adiantsVelhos.filter(a => !moverIds.has(a.id)).reduce((s, a) => s + (a.valor || 0), 0);
    const saldoVelho = comissaoVelha - adiantadoVelho;
    const debito = saldoVelho < -0.005 ? -saldoVelho : 0;
    const hojeBR = new Date().toLocaleDateString("pt-BR");

    const linhas = jaExiste ? [] : produtos.length
      ? produtos.map(c => ({ id:newId(), safra:novo, produto:c.produto, qtd:0, precoUnit:c.precoUnit||0, total:0, obs:"" }))
      : [{ id:newId(), safra:novo, produto:"", qtd:0, precoUnit:0, total:0, obs:"" }];   // linha em branco: a pasta não some vazia
    setComissaoRecords(rs => [...rs, ...linhas]);
    setComissaoAdiant(as => [
      ...as.map(a => moverIds.has(a.id) ? { ...a, safra:novo } : a),
      ...(debito ? [{ id:newId(), safra:novo, data:hojeBR, valor:debito, obs:`Saldo devedor trazido da safra ${safraAtual}` }] : []),
    ]);
    setComissaoSafraSel(novo);
    const resumo = [jaExiste ? `Safra ${novo} atualizada.` : `Safra ${novo} aberta.`];
    resumo.push(`Resultado da ${safraAtual}: comissão ${fmt(comissaoVelha)} − adiantado ${fmt(adiantadoVelho)} = ${fmt(saldoVelho)}.`);
    if (moverIds.size) resumo.push(`${moverIds.size} adiantamento(s) passaram para ${novo}.`);
    if (debito) resumo.push(`Saldo devedor de ${fmt(debito)} da ${safraAtual} entrou como adiantamento na ${novo}. A ${safraAtual} continua mostrando o saldo devedor, como nas safras anteriores.`);
    else resumo.push(`A ${safraAtual} fechou com saldo de ${fmt(saldoVelho)} — não havia débito pra carregar.`);
    window.alert(resumo.join("\n\n"));
  }
  function renomearGerente(novoNome) {
    const nome = novoNome.trim();
    if (!nome) return;
    setGerenteNome(nome);
  }
  function submitChuva() {
    if (!newChuva.data.trim() || !newChuva.mm) { setChuvaSubmitError("Preencha Data e Milímetros para adicionar a chuva."); return; }
    addRecord(setChuvaRecords, { safra:chuvaSafraSel, lote:chuvaLoteTab, data:newChuva.data.trim(), mm:parseFloat(newChuva.mm)||0, obs:newChuva.obs.trim() });
    setNewChuva({data:"",mm:"",obs:""});
    setChuvaSubmitError("");
    setAddingChuva(false);
  }
  function submitPeca() {
    if (!newPeca.nome.trim()) { setPecaSubmitError("Preencha o Nome da peça para adicionar."); return; }
    addRecord(setPecasRecords, { codigo:newPeca.codigo.trim(), nome:newPeca.nome.trim(),
      localizacao:newPeca.localizacao.trim(), quantidade:parseFloat(newPeca.quantidade)||0, obs:newPeca.obs.trim() });
    setNewPeca({codigo:"",nome:"",localizacao:"",quantidade:"",obs:""});
    setPecaSubmitError("");
    setAddingPeca(false);
  }
  function submitInsumoEstoque() {
    if (!newInsumoEstoque.nome.trim()) { setInsumoEstoqueSubmitError("Preencha o Nome do produto para adicionar."); return; }
    addRecord(setInsumosEstoqueRecords, { categoria:newInsumoEstoque.categoria, nome:newInsumoEstoque.nome.trim(),
      ingredienteAtivo:newInsumoEstoque.ingredienteAtivo.trim(),
      unidade:newInsumoEstoque.unidade, quantidade:parseFloat(newInsumoEstoque.quantidade)||0,
      vencimento:newInsumoEstoque.vencimento.trim(), obs:newInsumoEstoque.obs.trim() });
    setNewInsumoEstoque({categoria:newInsumoEstoque.categoria,nome:"",ingredienteAtivo:"",unidade:newInsumoEstoque.unidade,quantidade:"",vencimento:"",obs:""});
    setInsumoEstoqueSubmitError("");
    setAddingInsumoEstoque(false);
  }

  // ── Áreas (talhões) ──
  function handleAreaKmlUpload(e) {
    const file = e.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = ev => {
      try {
        const talhoes = parseKML(ev.target.result);
        if (!talhoes.length) { setAreaKmlMsg({ok:false, texto:"Não encontrei nenhuma área (polígono) nesse KML."}); return; }
        if (talhoes.length===1) {
          setNewArea(p=>({...p, nome: talhoes[0].nome, areaHa: talhoes[0].areaHa.toFixed(2)}));
          setAreaKmlMsg({ok:true, texto:`✓ Área lida: ${fmtN(talhoes[0].areaHa,1)} ha.`});
        } else {
          talhoes.forEach(t => addRecord(setAreasRecords, { nome:t.nome, areaHa: Number(t.areaHa.toFixed(2)), obs:"" }));
          setAreaKmlMsg({ok:true, texto:`✓ ${talhoes.length} áreas importadas direto do KML: ${talhoes.map(t=>t.nome).join(", ")}.`});
        }
      } catch {
        setAreaKmlMsg({ok:false, texto:"Não consegui ler esse arquivo KML."});
      }
    };
    reader.readAsText(file);
    e.target.value = "";
  }
  function submitArea() {
    if (!newArea.nome.trim()) { setAreaSubmitError("Preencha o nome da área."); return; }
    const areaHa = parseFloat(newArea.areaHa)||0;
    if (areaHa<=0) { setAreaSubmitError("Informe a área em hectares (envie o KML ou digite manualmente)."); return; }
    addRecord(setAreasRecords, { nome:newArea.nome.trim(), areaHa, obs:newArea.obs.trim() });
    setNewArea({nome:"",areaHa:"",obs:""});
    setAreaSubmitError("");
    setAddingArea(false);
    setAreaKmlMsg(null);
  }

  // ── Safras de cultivo (ciclo: cultura + áreas vinculadas) ──
  function toggleAreaCiclo(areaId) {
    setNewCiclo(p=>({...p, areaIds: p.areaIds.includes(areaId) ? p.areaIds.filter(id=>id!==areaId) : [...p.areaIds, areaId]}));
  }
  function submitCiclo() {
    if (!newCiclo.nome.trim()) { setCicloSubmitError("Preencha o nome da safra (ex: Safra Soja 26/27)."); return; }
    if (!newCiclo.areaIds.length) { setCicloSubmitError("Selecione ao menos uma área."); return; }
    addRecord(setCiclosRecords, { nome:newCiclo.nome.trim(), cultura:newCiclo.cultura, areaIds:newCiclo.areaIds,
      dataInicio:newCiclo.dataInicio.trim(), status:"Ativa", obs:newCiclo.obs.trim() });
    setNewCiclo({nome:"",cultura:CULTURAS_CICLO[0],areaIds:[],dataInicio:"",obs:""});
    setCicloSubmitError("");
    setAddingCiclo(false);
  }
  function encerrarCiclo(id) { updateRecordField(setCiclosRecords, id, "status", "Encerrada"); }
  function reabrirCiclo(id) { updateRecordField(setCiclosRecords, id, "status", "Ativa"); }

  // ── Notas Fiscais (entrada de estoque + custo médio ponderado) ──
  function addItemNota() {
    const qtd = parseFloat(novoItemNota.quantidade)||0;
    const preco = parseFloat(novoItemNota.precoUnitario)||0;
    if (!qtd || !preco) { setNotaSubmitError("Preencha a quantidade e o preço unitário do produto."); return; }
    let nome, categoria, unidade, produtoIdGerado = null;
    const produtoId = novoItemNota.produtoId || null;
    if (produtoId) {
      const produto = insumosEstoqueRecords.find(p=>p.id===produtoId);
      if (!produto) return;
      nome = produto.nome; categoria = produto.categoria; unidade = produto.unidade;
    } else {
      if (!novoItemNota.produtoNovoNome.trim()) { setNotaSubmitError("Selecione um produto já cadastrado ou digite o nome de um novo."); return; }
      nome = novoItemNota.produtoNovoNome.trim();
      categoria = novoItemNota.categoria;
      unidade = novoItemNota.unidade;
      produtoIdGerado = newId();
    }
    setNewNota(p=>({...p, itens:[...p.itens, {
      produtoId, produtoIdGerado, nome, categoria, unidade,
      precoUnitario: preco, quantidade: qtd, valorTotal: preco*qtd
    }]}));
    setNovoItemNota({produtoId:"",produtoNovoNome:"",categoria:GRUPOS_ESTOQUE_INSUMOS[0],unidade:"L",precoUnitario:"",quantidade:""});
    setNotaSubmitError("");
  }
  function removeItemNota(idx) {
    setNewNota(p=>({...p, itens: p.itens.filter((_,i)=>i!==idx)}));
  }
  function submitNota() {
    if (!newNota.itens.length) { setNotaSubmitError("Adicione ao menos um produto à nota."); return; }
    const valorTotalNota = newNota.itens.reduce((s,it)=>s+it.valorTotal,0);
    setInsumosEstoqueRecords(recs => {
      let updated = recs.map(r=>({...r}));
      newNota.itens.forEach(it => {
        if (it.produtoId) {
          updated = updated.map(r => {
            if (r.id!==it.produtoId) return r;
            const estoqueAntes = r.quantidade||0;
            const custoAntes = r.custoMedio||0;
            const novaQtd = estoqueAntes + it.quantidade;
            const novoCusto = novaQtd>0 ? (estoqueAntes*custoAntes + it.quantidade*it.precoUnitario)/novaQtd : it.precoUnitario;
            return {...r, quantidade: novaQtd, custoMedio: novoCusto};
          });
        } else {
          updated.push({ id: it.produtoIdGerado, categoria: it.categoria, nome: it.nome, unidade: it.unidade,
            quantidade: it.quantidade, custoMedio: it.precoUnitario, vencimento:"", obs:"" });
        }
      });
      return updated;
    });
    addRecord(setNotasFiscaisRecords, {
      fornecedor: newNota.fornecedor.trim(), numero: newNota.numero.trim(),
      data: newNota.data.trim()||new Date().toLocaleDateString("pt-BR"),
      itens: newNota.itens, valorTotalNota, obs: newNota.obs.trim()
    });
    setNewNota({fornecedor:"",numero:"",data:"",itens:[],obs:""});
    setNotaSubmitError("");
    setAddingNota(false);
  }

  // ── Ajuste manual de estoque ──
  function submitMovimentacao() {
    const qtd = parseFloat(newMovimentacao.quantidade)||0;
    if (!newMovimentacao.produtoId || !qtd) { setMovimentacaoSubmitError("Selecione o produto e informe a quantidade."); return; }
    const produto = insumosEstoqueRecords.find(p=>p.id===newMovimentacao.produtoId);
    if (!produto) return;
    const delta = newMovimentacao.tipo==="Entrada" ? qtd : -qtd;
    const estoqueAntes = produto.quantidade||0;
    const estoqueDepois = estoqueAntes+delta;
    setInsumosEstoqueRecords(recs => recs.map(r=>r.id===produto.id?{...r,quantidade:estoqueDepois}:r));
    addRecord(setMovimentacoesEstoqueRecords, {
      produtoId: produto.id, nome: produto.nome, categoria: produto.categoria, unidade: produto.unidade,
      tipo: newMovimentacao.tipo, quantidade: qtd, estoqueAntes, estoqueDepois,
      motivo: newMovimentacao.motivo.trim(), data: newMovimentacao.data.trim()||new Date().toLocaleDateString("pt-BR")
    });
    setNewMovimentacao({produtoId:"",tipo:"Entrada",quantidade:"",motivo:"",data:""});
    setMovimentacaoSubmitError("");
    setAddingMovimentacao(false);
  }

  // ── Aplicações (Planejado → Realizado: baixa e custo só ao realizar) ──
  function toggleAreaAplicacao(areaId) {
    setNovaAplicacao(p=>({...p, areaIds: p.areaIds.includes(areaId) ? p.areaIds.filter(id=>id!==areaId) : [...p.areaIds, areaId]}));
  }
  function addItemAplicacao() {
    if (!novoItemAplicacao.produtoId || !novoItemAplicacao.dose) { setAplicacaoSubmitError("Selecione o produto e a dose por hectare."); return; }
    const produto = insumosEstoqueRecords.find(p=>p.id===novoItemAplicacao.produtoId);
    if (!produto) return;
    setNovaAplicacao(p=>({...p, itens:[...p.itens, {
      produtoId: produto.id, nome: produto.nome, categoria: produto.categoria, unidade: produto.unidade,
      dose: parseFloat(novoItemAplicacao.dose)||0
    }]}));
    setNovoItemAplicacao({produtoId:"",dose:""});
    setAplicacaoSubmitError("");
  }
  function removeItemAplicacao(idx) {
    setNovaAplicacao(p=>({...p, itens: p.itens.filter((_,i)=>i!==idx)}));
  }
  function resetFormAplicacao() {
    setNovaAplicacao({cicloId:"",areaIds:[],dataPlanejada:"",vazao:"",capacidadeTanque:"",itens:[],obs:""});
    setNovoItemAplicacao({produtoId:"",dose:""});
    setAplicacaoSubmitError("");
    setAddingAplicacao(false);
    setAplicacaoFormTab("produtos");
  }
  function salvarAplicacaoPlanejada() {
    if (!novaAplicacao.areaIds.length) { setAplicacaoSubmitError("Selecione ao menos uma área."); return; }
    if (!novaAplicacao.itens.length) { setAplicacaoSubmitError("Adicione ao menos um produto."); return; }
    const areasSelecionadas = areasRecords.filter(a=>novaAplicacao.areaIds.includes(a.id));
    const areaTotalHa = areasSelecionadas.reduce((s,a)=>s+(a.areaHa||0),0);
    const vazao = parseFloat(novaAplicacao.vazao)||0;
    const capacidadeTanque = parseFloat(novaAplicacao.capacidadeTanque)||0;
    const areaPorTanqueHa = (vazao>0 && capacidadeTanque>0) ? capacidadeTanque/vazao : 0;
    const itensSalvos = novaAplicacao.itens.map(it => ({
      produtoId: it.produtoId, nome: it.nome, categoria: it.categoria, unidade: it.unidade,
      dose: it.dose, qtdTotal: it.dose*areaTotalHa, qtdPorTanque: areaPorTanqueHa>0 ? it.dose*areaPorTanqueHa : null
    }));
    addRecord(setAplicacoesRecords, {
      cicloId: novaAplicacao.cicloId||null,
      areaIds: novaAplicacao.areaIds, areaNomes: areasSelecionadas.map(a=>a.nome), areaTotalHa,
      dataPlanejada: novaAplicacao.dataPlanejada.trim()||new Date().toLocaleDateString("pt-BR"), dataRealizada: null,
      status: "Planejado", vazao, capacidadeTanque, areaPorTanqueHa,
      itens: itensSalvos, obs: novaAplicacao.obs.trim()
    });
    resetFormAplicacao();
  }
  function iniciarRealizarAplicacao(id) {
    setRealizandoAplicacaoId(id);
    setDataRealizarInput(new Date().toLocaleDateString("pt-BR"));
  }
  function confirmarRealizarAplicacao() {
    const aplicacao = aplicacoesRecords.find(a=>a.id===realizandoAplicacaoId);
    if (!aplicacao) { setRealizandoAplicacaoId(null); return; }
    const itensProcessados = aplicacao.itens.map(it => {
      const produto = insumosEstoqueRecords.find(p=>p.id===it.produtoId);
      const estoqueAntes = produto ? (produto.quantidade||0) : 0;
      const custoUnitario = produto ? (produto.custoMedio||0) : 0;
      const estoqueDepois = estoqueAntes - it.qtdTotal;
      const faltante = Math.max(0, it.qtdTotal-estoqueAntes);
      const custoTotal = it.qtdTotal*custoUnitario;
      return { ...it, estoqueAntes, estoqueDepois, faltante, custoUnitario, custoTotal };
    });
    setInsumosEstoqueRecords(recs => recs.map(r => {
      const item = itensProcessados.find(it=>it.produtoId===r.id);
      return item ? {...r, quantidade: item.estoqueDepois} : r;
    }));
    setAplicacoesRecords(recs => recs.map(r => r.id===aplicacao.id
      ? {...r, status:"Realizado", dataRealizada: dataRealizarInput.trim()||new Date().toLocaleDateString("pt-BR"), itens: itensProcessados}
      : r));
    setAplicacaoConfirmMsg({ itens: itensProcessados });
    setRealizandoAplicacaoId(null);
    setDataRealizarInput("");
  }
  function imprimirAplicacao(id) {
    setPrintAplicacaoId(id);
    setTimeout(()=>window.print(), 60);
  }

  function submitCompra() {
    if (!newCompra.produto.trim()) return;
    const quantidade = parseNumBR(newCompra.quantidade)||0;
    const precoUnitario = parseNumBR(newCompra.precoUnitario)||0;
    addRecord(setComprasRecords, { safra:newCompra.safra.trim()||safraAtiva, categoria:newCompra.categoria.trim()||"Adubação",
      produto:newCompra.produto.trim(), unidade:newCompra.unidade, quantidade, precoUnitario,
      valorTotal:precoUnitario*quantidade, fornecedor:newCompra.fornecedor.trim(), data:newCompra.data.trim(), obs:newCompra.obs.trim(),
      tratamento:newCompra.tratamento.trim() });
    setNewCompra({safra:"",produto:"",categoria:"Adubação",unidade:"TN",quantidade:"",precoUnitario:"",fornecedor:"",data:"",obs:"",tratamento:""});
    setAddingCompra(false);
  }
  // Edita Quantidade ou Preço Unit. de uma compra já lançada e recalcula o Valor Total junto —
  // antes só calculava o total na hora de criar a linha (submitCompra/importação), então editar
  // depois não atualizava o total.
  function updateCompraQtdPreco(id, field, value) {
    setComprasRecords(rs => rs.map(r => {
      if (r.id !== id) return r;
      const novo = { ...r, [field]: parseNumBR(value) };
      novo.valorTotal = novo.quantidade*novo.precoUnitario;
      return novo;
    }));
  }

  const ImportButton = ({label, onFile, color}) => {
    const inputRef = useRef(null);
    return (
      <>
        <input ref={inputRef} type="file" accept=".csv,.xlsx,.xls" style={{display:"none"}}
          onChange={e=>{ const f=e.target.files[0]; if (f) onFile(f); e.target.value=""; }} />
        <button onClick={()=>inputRef.current.click()}
          style={{padding:"6px 14px",background:color||"#37474f",border:"none",borderRadius:6,color:"#fff",fontSize:11,cursor:"pointer"}}>
          📥 {label}
        </button>
      </>
    );
  };

  const RecEditCell = ({recKey,field,value,onCommit,type="text",align}) => {
    const editKey = recKey+"|"+field;
    const isEd = editingRecordCell===editKey;
    if (isEd) return (
      // type="text" (não "number") porque o valor exibido vem formatado em pt-BR (vírgula
      // decimal), e um <input type="number"> nativo rejeita vírgula e zera o campo.
      <input autoFocus type={type==="number"?"text":type} inputMode={type==="number"?"decimal":undefined} defaultValue={value}
        style={{width:"100%",padding:"3px 6px",fontSize:12,border:"2px solid #90a4ae",borderRadius:4}}
        onBlur={e=>{onCommit(e.target.value);setEditingRecordCell(null);}}
        onKeyDown={e=>{if(e.key==="Enter")e.target.blur();if(e.key==="Escape")setEditingRecordCell(null);}}/>
    );
    return (
      <span onClick={()=>setEditingRecordCell(editKey)} style={{cursor:"pointer",display:"block",textAlign:align||"left",minWidth:30}} title="Clique para editar">
        {value===""||value==null?<span style={{color:"var(--t-fg-cccccc, #ccc)"}}>—</span>:value}
        <span style={{fontSize:8,color:"var(--t-fg-bbbbbb, #bbb)",marginLeft:4}}>✏</span>
      </span>
    );
  };

  const EditCell = ({catIdx,prodIdx,field,type="number",value,truncate}) => {
    const isEd = editingCell?.catIdx===catIdx&&editingCell?.prodIdx===prodIdx&&editingCell?.field===field;
    if (isEd) return (
      // type="text" (não "number") porque o valor exibido vem formatado em pt-BR (vírgula
      // decimal, ex: "0,5"), e um <input type="number"> nativo rejeita vírgula e zera o campo.
      <input autoFocus type={type==="number"?"text":type} inputMode={type==="number"?"decimal":undefined} defaultValue={value}
        style={{width:"100%",padding:"3px 6px",fontSize:12,border:"2px solid "+colors.badge,borderRadius:4,background:colors.light}}
        onBlur={e=>{updateField(catIdx,prodIdx,field,e.target.value);setEditingCell(null);}}
        onKeyDown={e=>{
          if (e.key==="Enter") { e.target.blur(); return; }
          if (e.key==="Escape") { setEditingCell(null); return; }
          if (e.key!=="Tab") return;
          // Salvar re-renderiza a tabela e desmonta este campo no meio da troca de foco do
          // navegador — aí o Tab nativo se perde e o foco cai no corpo da página. Então movemos
          // o foco na mão, pra célula seguinte da mesma linha, depois que o React redesenhou.
          const td = e.target.closest("td"), tr = e.target.closest("tr");
          if (!td || !tr) return; // fora da tabela (cartões do celular): deixa o Tab normal
          e.preventDefault();
          const chave = tr.getAttribute("data-prod");
          const col = [...tr.children].indexOf(td);
          const passo = e.shiftKey ? -1 : 1;
          updateField(catIdx,prodIdx,field,e.target.value);
          setEditingCell(null);
          setTimeout(()=>{
            const linhas = [...document.querySelectorAll("tr[data-prod]")];
            const iLinha = linhas.findIndex(l => l.getAttribute("data-prod")===chave);
            if (iLinha < 0) return;
            const focavel = td => td.querySelector('[tabindex="0"], select, textarea');
            // Procura na linha atual a partir da célula seguinte; chegando ao fim, continua na
            // próxima linha (no começo dela), como numa planilha.
            for (let l=iLinha; l>=0 && l<linhas.length; l+=passo) {
              const cels = [...linhas[l].children];
              const inicio = l===iLinha ? col+passo : (passo>0 ? 0 : cels.length-1);
              for (let i=inicio; i>=0 && i<cels.length; i+=passo) {
                const alvo = focavel(cels[i]);
                if (alvo) { alvo.focus(); return; }
              }
            }
          }, 0);
        }}/>
    );
    // tabIndex + onFocus: fora do modo de edição a célula é só texto, que o Tab ignora — antes o
    // Tab saltava do produto direto pros poucos campos "de verdade" da linha (unidade, observação
    // e o ✕ de remover). Assim cada célula entra na ordem do Tab e já abre pra edição ao receber
    // o foco, andando de campo em campo como numa planilha.
    // truncate: mostra numa linha só, cortando com "…" (com o texto inteiro no title, ao passar
    // o mouse) — usado no I.A. da tabela, que com mais de um ingrediente ("A + B") quebrava em
    // várias linhas e deixava a linha do produto mais alta que as outras, espaçando a tabela toda.
    return <span tabIndex={0} onClick={()=>setEditingCell({catIdx,prodIdx,field})}
      onFocus={()=>setEditingCell({catIdx,prodIdx,field})}
      style={{cursor:"pointer",display:"block",minWidth:30,outline:"none",...(truncate?{whiteSpace:"nowrap",overflow:"hidden",textOverflow:"ellipsis"}:null)}}
      title={truncate ? (value||"Clique para editar") : "Clique para editar"}>
      {value||<span style={{color:"var(--t-fg-cccccc, #ccc)"}}>—</span>}<span style={{fontSize:8,color:"var(--t-fg-bbbbbb, #bbb)",marginLeft:2}}>✏</span>
    </span>;
  };

  // Observação da Programação: textarea sempre visível (não precisa clicar pra ler/editar) que
  // cresce sozinha em altura conforme o texto quebra em mais linhas — em vez de um campo de uma
  // linha só, que escondia o texto comprido rolando dentro do campo.
  const ObsCell = ({catIdx,prodIdx,value,align="center",boxed=false}) => {
    const ref = useRef(null);
    const ajustarAltura = el => { if (el) { el.style.height="auto"; el.style.height=el.scrollHeight+"px"; } };
    useEffect(()=>{ ajustarAltura(ref.current); });
    return (
      <textarea ref={ref} defaultValue={value||""} rows={1}
        onInput={e=>ajustarAltura(e.target)}
        onBlur={e=>updateField(catIdx,prodIdx,"obs",e.target.value)}
        style={{width:"100%",padding:boxed?"6px 8px":"4px 6px",fontSize:boxed?13:11,border:"1px solid "+(boxed?"var(--t-bd-e0e0e0, #e0e0e0)":"transparent"),borderRadius:4,background:"transparent",resize:"none",overflow:"hidden",fontFamily:"inherit",color:boxed?"var(--t-fg-333333, #333)":"var(--t-fg-888888, #888)",textAlign:align,display:"block"}}/>
    );
  };

  // ── PDF print helper ──
  function printView(title) {
    window.print();
  }

  // ── NAV ──
  const isCotView = appView.startsWith("cot_");
  const navBg = appView==="dashboard" ? (temaEscuro ? "#15130F" : "#1a5c2e") : temaEscuro && !isCotView ? "#15130F" : isCotView ? "#0d1e36" : appView.startsWith("prog_inv")||appView.startsWith("resumo_inv") ? "#2c1810" : colors.bg;

  const MAIN_TABS = [
    { id:"dashboard",      label:"Dashboard",           icon:"grid", group:null },
    { id:"resumo_verao",   label:"Resumo Verão",          icon:"trend", group:"Resumos" },
    { id:"resumo_inv",     label:"Resumo Inverno",        icon:"trend", group:"Resumos" },
    { id:"prog_verao",     label:"Verão",                icon:"sprout", group:"Programação" },
    { id:"prog_inv",       label:"Inverno",               icon:"wheat", group:"Programação" },
    { id:"plan_verao",     label:"Plano Verão",           icon:"map", group:"Planejamento" },
    { id:"plan_inv",       label:"Plano Inverno",         icon:"map", group:"Planejamento" },
    { id:"ts_verao",       label:"TS / Kit Sulco Verão",  icon:"wheat", group:"Planejamento" },
    { id:"ts_inv",         label:"TS / Kit Sulco Inverno",icon:"wheat", group:"Planejamento" },
    { id:"cot_verao_adub", label:"Cot. Adub. Verão",      icon:"sprout", group:"Cotação" },
    { id:"cot_verao_sem",  label:"Cot. Sementes Verão",   icon:"wheat", group:"Cotação" },
    { id:"cot_verao_ins",  label:"Cot. Insumos Verão",    icon:"coin", group:"Cotação" },
    { id:"cot_inv_adub",   label:"Cot. Adub. Inverno",    icon:"sprout", group:"Cotação" },
    { id:"cot_inv_sem",    label:"Cot. Sementes Inverno", icon:"wheat", group:"Cotação" },
    { id:"cot_inv_ins",    label:"Cot. Insumos Inverno",  icon:"coin", group:"Cotação" },
    { id:"colheita",       label:"Colheita",              icon:"wheat", group:null },
    { id:"vendas",         label:"Vendas",                icon:"trend", group:null },
    { id:"compras",        label:"Compras",               icon:"cart", group:null },
    { id:"financeiro",     label:"Operações Financeiras", icon:"chart", group:null },
    { id:"comissoes",      label:"Comissões",             icon:"percent", group:null },
    { id:"chuva",          label:"Pluviometria",          icon:"drop", group:null },
    { id:"pecas",          label:"Estoque de Peças",      icon:"bolt", group:null },
    { id:"insumos",        label:"Estoque de Insumos",    icon:"flask", group:null },
    { id:"fornecedores",   label:"Fornecedores",          icon:"users", group:null },
    { id:"safras",         label:"Safras",                icon:"folder", group:null },
    { id:"backup",         label:"Backup",                icon:"save", group:null },
  ];

  // ── Acesso: dono (senha) vs. equipe (sem senha, só as telas de estoque) ──
  function loginDono() {
    if (roleLoginPass !== ADMIN_PASSWORD) { setRoleLoginError("Senha incorreta."); return; }
    saveRole("dono"); setAppRole("dono"); setRoleLoginPass(""); setRoleLoginError("");
  }
  function loginEquipe() {
    saveRole("equipe"); setAppRole("equipe"); setAppView("pecas");
  }
  function sairDoAcesso() {
    saveRole(null); setAppRole(null); setAppView("dashboard"); setSidebarOpen(false);
  }
  // Trava: se por algum motivo a equipe cair numa tela que não é dela (ex: link direto), volta pro Estoque de Peças.
  useEffect(() => {
    if (appRole==="equipe" && !EQUIPE_VIEWS.includes(appView)) setAppView("pecas");
  }, [appRole, appView]);

  // ── Set cotContext when entering cot views ──
  useEffect(() => {
    if (appView==="cot_verao_adub") setCotContext({safra:"verao",tipo:"adub"});
    else if (appView==="cot_verao_ins") setCotContext({safra:"verao",tipo:"ins"});
    else if (appView==="cot_verao_sem") setCotContext({safra:"verao",tipo:"sem"});
    else if (appView==="cot_inv_adub") setCotContext({safra:"inv",tipo:"adub"});
    else if (appView==="cot_inv_ins") setCotContext({safra:"inv",tipo:"ins"});
    else if (appView==="cot_inv_sem") setCotContext({safra:"inv",tipo:"sem"});
    if (appView.startsWith("cot_")) { setCotScreen("login"); setCotRole(null); }
  }, [appView]);

  const tintColor = isCotView ? "10,22,40" : temaEscuro ? "27,25,21" : appView.includes("inv") ? "26,15,0" : "240,244,248";
  const tintAlpha = temaEscuro && !isCotView ? 0.95 : isCotView || appView.includes("inv") ? 0.82 : 0.86;

  // ══════════════════════════════════════════════════════
  // LINK DE FORNECEDOR (?token=...&safra=...&tipo=...): acesso direto só àquela cotação, sem
  // senha de dono. Recalcula a cada render (não guarda num useState) pra ficar sempre em dia com
  // a lista de fornecedores assim que o Firebase sincronizar — num celular que nunca abriu o app,
  // o localStorage começa vazio/desatualizado, então validar só uma vez no mount podia dar "link
  // inválido" por engano antes do dado real chegar.
  // ══════════════════════════════════════════════════════
  // Login manual do fornecedor (alternativa ao link do WhatsApp, caso ele perca a mensagem):
  // digita o token, o app acha em qual lista (adub/sem/ins) ele está e pede pra escolher a
  // safra (o cadastro de fornecedor não é separado por temporada, só a cotação em si é).
  const [fornManualToken, setFornManualToken] = useState("");
  const [fornManualTipo, setFornManualTipo] = useState(null);
  const [fornManualSafra, setFornManualSafra] = useState(null);
  const [fornManualError, setFornManualError] = useState("");
  function tentarTokenManual() {
    const t = fornManualToken.trim();
    if (!t) return;
    const listas = [["adub",fornecedoresAdub],["ins",fornecedoresIns],["sem",sementesFornecedores]];
    const achou = listas.find(([,list]) => list.some(f=>f.token && f.token.toLowerCase()===t.toLowerCase()));
    if (!achou) { setFornManualError("Token não encontrado."); return; }
    setFornManualTipo(achou[0]);
    setFornManualError("");
  }
  const manualForn = (fornManualTipo && fornManualSafra) ? { token: fornManualToken.trim(), tipo: fornManualTipo, safra: fornManualSafra } : null;

  const linkForn = parseFornecedorLink() || manualForn;
  let linkFornMatch = null;
  if (linkForn) {
    const fns = getFornecedorList(linkForn.tipo);
    const idx = fns.findIndex(f => f.token && f.token.toLowerCase()===linkForn.token.toLowerCase());
    if (idx>=0) linkFornMatch = { ctx:{safra:linkForn.safra,tipo:linkForn.tipo}, nome:fns[idx].nome, idx };
  }
  const linkFornKey = linkFornMatch ? linkFornMatch.ctx.safra+"|"+linkFornMatch.ctx.tipo+"|"+linkFornMatch.nome : null;
  const linkFornSeeded = useRef(null);
  useEffect(() => {
    if (linkFornMatch && linkFornKey !== linkFornSeeded.current) {
      const fresh = getCotData(linkFornMatch.ctx);
      setMyPrices(fresh[linkFornMatch.nome] || {});
      linkFornSeeded.current = linkFornKey;
    }
    // eslint-disable-next-line
  }, [linkFornKey]);
  // Sem match ainda pode ser "dado real do Firebase não chegou" (mostra "carregando") ou "token
  // realmente não existe" (mostra erro) — dá um tempo pro Firebase responder antes de decidir.
  const linkFornReqKey = linkForn ? linkForn.token+"|"+linkForn.safra+"|"+linkForn.tipo : null;
  const [linkFornTimedOut, setLinkFornTimedOut] = useState(false);
  useEffect(() => {
    if (!linkFornReqKey) return;
    setLinkFornTimedOut(false);
    const t = setTimeout(()=>setLinkFornTimedOut(true), 4000);
    return () => clearTimeout(t);
  }, [linkFornReqKey]);

  if (linkForn) {
    if (!linkFornMatch) return (
      <div style={{minHeight:"100vh",display:"flex",alignItems:"center",justifyContent:"center",background:"#0a1628",padding:20,color:"#e8f4fd"}}>
        <div style={{textAlign:"center"}}>
          <div style={{fontSize:26,marginBottom:10}}>🌿</div>
          {linkFornTimedOut ? (<>
            <div style={{fontSize:14,color:"#ff6b6b",fontWeight:700,marginBottom:4}}>Link inválido ou expirado</div>
            <div style={{fontSize:12,color:"var(--t-fg-5a7a9a, #5a7a9a)"}}>Peça um novo link de convite.</div>
          </>) : (
            <div style={{fontSize:14,color:"var(--t-fg-5a7a9a, #5a7a9a)"}}>Carregando cotação…</div>
          )}
        </div>
      </div>
    );
    const ctx = linkFornMatch.ctx;
    const produtos = getProdutos(ctx);
    const categorias = [...new Set(produtos.map(p=>p.categoria))];
    const tipoLabel = ctx.tipo==="adub" ? "Adubação" : ctx.tipo==="sem" ? "Sementes" : "Insumos";
    const safraLabel = ctx.safra==="verao" ? "Verão" : "Inverno";
    const isIns = ctx.tipo==="ins";
    const color = FORN_COLORS[linkFornMatch.idx%8];
    const vencLabels = getVencLabels(ctx);
    const vencAtivos = getVencAtivos(ctx);
    const vencsAtivos = ["v1","v2"].filter(vk=>vencAtivos[vk]);
    const filled = Object.values(myPrices).filter(v=>v&&(v.v1>0||v.v2>0)).length;
    function handleCotSaveLink() {
      const fresh = {...getCotData(ctx)};
      fresh[linkFornMatch.nome] = myPrices;
      setCotData(ctx, fresh);
      setCotSaved(true);
      setTimeout(()=>setCotSaved(false),3000);
    }
    return (
      <div style={{minHeight:"100vh",background:"#0a1628",color:"#e8f4fd"}}>
        <div style={{background:"#111d35",borderBottom:"1px solid #1e3a5f",padding:"10px 20px",display:"flex",alignItems:"center",justifyContent:"space-between",flexWrap:"wrap",gap:8}}>
          <div>
            <div style={{fontSize:10,color:"#4a9eff",letterSpacing:3,textTransform:"uppercase"}}>Cotação {tipoLabel} · {safraLabel}</div>
            <div style={{fontSize:15,fontWeight:700,color:"#e8f4fd"}}>Fornecedor: <span style={{color}}>{linkFornMatch.nome}</span></div>
          </div>
          <div style={{display:"flex",alignItems:"center",gap:10}}>
            <span style={{fontSize:11,color:"var(--t-fg-5a7a9a, #5a7a9a)"}}>{filled}/{produtos.length} preenchidos</span>
            <button onClick={handleCotSaveLink} style={{padding:"9px 20px",background:cotSaved?"#2e7d32":"linear-gradient(135deg,#1565C0,#0d47a1)",border:"none",borderRadius:7,color:"#fff",fontSize:12,fontWeight:700,cursor:"pointer"}}>
              {cotSaved?"✓ Salvo!":"Salvar"}
            </button>
          </div>
        </div>
        <div style={{margin:"12px 20px 0",padding:"10px 14px",background:"#0d2040",borderLeft:`3px solid ${color}`,borderRadius:4,fontSize:11,color:"#7a9ab8"}}>
          ⚠ Preencha apenas o preço unitário (R$). Os preços dos outros fornecedores são invisíveis para você. Pode fechar esta aba quando terminar — seus preços já ficam salvos.
        </div>
        <div style={{padding:"10px 20px 0",display:"flex",gap:6,flexWrap:"wrap"}}>
          {["Todas",...categorias].map(cat=>(
            <button key={cat} onClick={()=>setFornCatFilter(cat)} style={{padding:"5px 12px",background:fornCatFilter===cat?color:"#111d35",border:`1px solid ${fornCatFilter===cat?color:"#1e3a5f"}`,borderRadius:18,color:fornCatFilter===cat?"#fff":"#7a9ab8",fontSize:11,cursor:"pointer"}}>{cat}</button>
          ))}
        </div>
        <div style={{padding:"12px 20px 40px"}}>
          {categorias.filter(cat=>fornCatFilter==="Todas"||cat===fornCatFilter).map(cat=>{
            const prods = produtos.filter(p=>p.categoria===cat);
            if (!prods.length) return null;
            const showIA = isIns && CAT_IA.has(cat);
            return (
              <div key={cat} style={{marginBottom:20}}>
                <div style={{fontSize:10,letterSpacing:3,color,textTransform:"uppercase",marginBottom:8,paddingBottom:5,borderBottom:`1px solid ${color}33`}}>{cat}</div>
                <div style={{display:"grid",gridTemplateColumns:`1fr 130px 150px 60px 100px ${showIA?"80px ":""}${vencsAtivos.map(()=>"140px").join(" ")}`,gap:1,background:"#1e3a5f22"}}>
                  {["Produto","Seu produto (nome comercial)","Observação (ex: dose do seu produto)","Unid.","Qtd. Total",...(showIA?["I.A."]:[]),...vencsAtivos.map(vk=>`Preço (${vencLabels[vk]})`)].map((h,hi)=>(
                    <div key={hi} style={{padding:"7px 10px",background:"#111d35",fontSize:10,color:"var(--t-fg-5a7a9a, #5a7a9a)",letterSpacing:1,textTransform:"uppercase"}}>{h}</div>
                  ))}
                  {prods.map((p,i)=>{
                    const key=p.nome.toLowerCase();
                    const entry=myPrices[key]||{};
                    const bg=i%2===0?"#0d1e36":"#0f2240";
                    return (
                      <React.Fragment key={key}>
                        <div style={{padding:"9px 10px",background:bg,fontSize:12,color:"#d0e8ff"}}>{p.nome}</div>
                        <div style={{padding:"5px 7px",background:bg}}>
                          <input value={entry.nomeComercial||""} placeholder="ex: nome que você vende"
                            onChange={e=>setMyPrices(prev=>({...prev,[key]:{...(prev[key]||{}),nomeComercial:e.target.value}}))}
                            style={{width:"100%",padding:"5px 9px",background:"#0a1628",border:`1px solid ${color}44`,borderRadius:5,color:"#e8f4fd",fontSize:11,outline:"none",boxSizing:"border-box"}}/>
                        </div>
                        <div style={{padding:"5px 7px",background:bg}}>
                          <input value={entry.obs||""} placeholder="ex: dose 0,5 L/ha"
                            onChange={e=>setMyPrices(prev=>({...prev,[key]:{...(prev[key]||{}),obs:e.target.value}}))}
                            style={{width:"100%",padding:"5px 9px",background:"#0a1628",border:`1px solid ${color}44`,borderRadius:5,color:"#e8f4fd",fontSize:11,outline:"none",boxSizing:"border-box"}}/>
                        </div>
                        <div style={{padding:"9px 10px",background:bg,fontSize:11,color:"var(--t-fg-5a7a9a, #5a7a9a)",textAlign:"center"}}>{p.unidade}</div>
                        <div style={{padding:"9px 10px",background:bg,fontSize:11,color:"#7a9ab8",textAlign:"right"}}>{fmtQtd(p.qtd_total)}</div>
                        {showIA && <div style={{padding:"9px 10px",background:bg,fontSize:10,color:"var(--t-fg-5a7a9a, #5a7a9a)"}}>{p.ingrediente_ativo||"—"}</div>}
                        {vencsAtivos.map(vk=>{
                          const val = entry[vk]!==undefined?entry[vk]:"";
                          return (
                            <div key={vk} style={{padding:"5px 7px",background:bg}}>
                              <input type="number" step="0.01" min="0" value={val}
                                onChange={e=>setMyPrices(prev=>({...prev,[key]:{...(prev[key]||{}),[vk]:e.target.value===""?"":parseFloat(e.target.value)}}))}
                                placeholder="0,00"
                                style={{width:"100%",padding:"5px 9px",background:val>0?"#0d2a4a":"#0a1628",border:`1px solid ${val>0?color+"88":"#1e3a5f"}`,borderRadius:5,color:val>0?"#e8f4fd":"var(--t-fg-5a7a9a, #5a7a9a)",fontSize:12,outline:"none",boxSizing:"border-box",textAlign:"right"}}/>
                            </div>
                          );
                        })}
                      </React.Fragment>
                    );
                  })}
                </div>
              </div>
            );
          })}
        </div>
      </div>
    );
  }

  // ══════════════════════════════════════════════════════
  // PORTA DE ENTRADA: escolha de acesso (dono vs. equipe)
  // ══════════════════════════════════════════════════════
  if (!appRole) return (
    <div style={{minHeight:"100vh",display:"flex",alignItems:"center",justifyContent:"center",background:"#0d1f14",padding:20}}>
      <div style={{width:"100%",maxWidth:380,background:"#132a1d",borderRadius:16,padding:"32px 28px",boxShadow:"0 24px 80px rgba(0,0,0,0.5)",border:"1px solid rgba(255,255,255,0.08)"}}>
        <div style={{textAlign:"center",marginBottom:26}}>
          <div style={{fontSize:26,marginBottom:6}}>🌿</div>
          <div style={{fontSize:19,fontWeight:800,color:"#fff"}}>GC Agro</div>
          <div style={{fontSize:12,color:"#8fb89c",marginTop:4}}>Quem está acessando?</div>
        </div>

        <div style={{marginBottom:18}}>
          <div style={{fontSize:11,color:"#8fb89c",textTransform:"uppercase",letterSpacing:1,marginBottom:8}}>👷 Equipe (chefe / funcionário)</div>
          <div style={{fontSize:12,color:"var(--t-fg-6a9a7a, #6a9a7a)",marginBottom:10}}>Acesso direto ao Estoque de Peças, sem senha.</div>
          <button onClick={loginEquipe}
            style={{width:"100%",padding:"13px",background:"rgba(255,255,255,0.08)",border:"1px solid rgba(255,255,255,0.15)",borderRadius:8,color:"#fff",fontSize:14,fontWeight:700,cursor:"pointer"}}>
            🔧 Entrar como equipe
          </button>
        </div>

        <div style={{height:1,background:"rgba(255,255,255,0.1)",margin:"20px 0"}}/>

        <div>
          <div style={{fontSize:11,color:"#8fb89c",textTransform:"uppercase",letterSpacing:1,marginBottom:8}}>🔑 Dono da fazenda</div>
          <input type="password" value={roleLoginPass} onChange={e=>{setRoleLoginPass(e.target.value);setRoleLoginError("");}}
            onKeyDown={e=>e.key==="Enter"&&loginDono()} placeholder="Senha"
            style={{width:"100%",padding:"12px 14px",background:"#0d1f14",border:"1px solid rgba(255,255,255,0.15)",borderRadius:8,color:"#fff",fontSize:14,outline:"none",boxSizing:"border-box",marginBottom:roleLoginError?8:12}}/>
          {roleLoginError && <div style={{color:"#ff6b6b",fontSize:12,marginBottom:10}}>{roleLoginError}</div>}
          <button onClick={loginDono} disabled={!roleLoginPass}
            style={{width:"100%",padding:"13px",background:roleLoginPass?"linear-gradient(135deg,#2e7d32,var(--t-bg-1b5e20, #1b5e20))":"#2a3d2f",border:"none",borderRadius:8,color:"#fff",fontSize:14,fontWeight:700,cursor:roleLoginPass?"pointer":"not-allowed"}}>
            Entrar como dono
          </button>
        </div>

        <div style={{height:1,background:"rgba(255,255,255,0.1)",margin:"20px 0"}}/>

        <div>
          <div style={{fontSize:11,color:"#8fb89c",textTransform:"uppercase",letterSpacing:1,marginBottom:8}}>🚜 Fornecedor</div>
          {!fornManualTipo ? (<>
            <div style={{fontSize:12,color:"var(--t-fg-6a9a7a, #6a9a7a)",marginBottom:10}}>Recebeu um link de convite? Abra ele direto. Perdeu a mensagem? Digite seu token aqui.</div>
            <input value={fornManualToken} onChange={e=>{setFornManualToken(e.target.value);setFornManualError("");}}
              onKeyDown={e=>e.key==="Enter"&&tentarTokenManual()} placeholder="Seu token (ex: YA-42RW)"
              style={{width:"100%",padding:"12px 14px",background:"#0d1f14",border:"1px solid rgba(255,255,255,0.15)",borderRadius:8,color:"#fff",fontSize:14,outline:"none",boxSizing:"border-box",marginBottom:fornManualError?8:12}}/>
            {fornManualError && <div style={{color:"#ff6b6b",fontSize:12,marginBottom:10}}>{fornManualError}</div>}
            <button onClick={tentarTokenManual} disabled={!fornManualToken.trim()}
              style={{width:"100%",padding:"13px",background:fornManualToken.trim()?"rgba(255,255,255,0.08)":"#1a2a1e",border:"1px solid rgba(255,255,255,0.15)",borderRadius:8,color:"#fff",fontSize:14,fontWeight:700,cursor:fornManualToken.trim()?"pointer":"not-allowed"}}>
              Entrar como fornecedor
            </button>
          </>) : (<>
            <div style={{fontSize:12,color:"var(--t-fg-6a9a7a, #6a9a7a)",marginBottom:10}}>Token certo! Qual cotação você quer preencher?</div>
            <div style={{display:"flex",gap:8,marginBottom:8}}>
              <button onClick={()=>setFornManualSafra("verao")} style={{flex:1,padding:"12px",background:"rgba(255,255,255,0.08)",border:"1px solid rgba(255,255,255,0.15)",borderRadius:8,color:"#fff",fontSize:13,fontWeight:700,cursor:"pointer"}}>☀️ Verão</button>
              <button onClick={()=>setFornManualSafra("inv")} style={{flex:1,padding:"12px",background:"rgba(255,255,255,0.08)",border:"1px solid rgba(255,255,255,0.15)",borderRadius:8,color:"#fff",fontSize:13,fontWeight:700,cursor:"pointer"}}>❄️ Inverno</button>
            </div>
            <div onClick={()=>{setFornManualTipo(null);setFornManualToken("");}} style={{fontSize:11,color:"var(--t-fg-6a9a7a, #6a9a7a)",cursor:"pointer",textAlign:"center"}}>‹ Voltar</div>
          </>)}
        </div>
      </div>
    </div>
  );

  return (
    <>
    <div className={printAplicacaoId?"print-hide":undefined} style={{minHeight:"100vh",fontFamily:"Manrope,system-ui,sans-serif"}}>
      {/* Foto de fundo fixa, com um véu semi-transparente por cima (cor muda por seção) para manter a leitura */}
      <div style={{position:"fixed",inset:0,zIndex:-1,
        backgroundImage:"url('images/bg-soja.jpg')",backgroundSize:"cover",backgroundPosition:"center"}}/>
      <div style={{position:"fixed",inset:0,zIndex:-1,background:`rgba(${tintColor},${tintAlpha})`}}/>
      <div style={{minHeight:"100vh"}}>

      {/* ── TOP NAV ── */}
      {/* print-hide: sem isso o cabeçalho (logo, safra, botões) imprimia em toda página impressa,
          empurrando o conteúdo de verdade — foi o que ajudava a estourar o Plano de Campo pra duas
          folhas, e fazia o título "Planejamento de Campo — Safra X" parecer puxado/desalinhado. */}
      <div className="print-hide" style={{background:navBg,color:"#fff",position:"sticky",top:0,zIndex:200,boxShadow:"0 2px 8px rgba(0,0,0,0.25)"}}>
        <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",flexWrap:"wrap",rowGap:6,padding:isMobile?"7px 12px":"0 16px",minHeight:52}}>
          <div style={{display:"flex",alignItems:"center",gap:isMobile?8:12}}>
            <button onClick={()=>setSidebarOpen(true)} aria-label="Abrir menu"
              style={{background:"rgba(255,255,255,0.12)",border:"none",borderRadius:6,color:"#fff",width:34,height:34,fontSize:17,cursor:"pointer"}}>☰</button>
            <span style={{fontSize:isMobile?16:18,fontWeight:800,letterSpacing:temaEscuro?-0.2:1,whiteSpace:"nowrap"}}>{temaEscuro ? <>GC <span style={{color:"#D9774A"}}>Agro</span></> : "🌿 GC Agro"}</span>
            <span style={{fontSize:10,opacity:0.6,background:"rgba(255,255,255,0.1)",padding:"2px 8px",borderRadius:10,whiteSpace:"nowrap"}}>{safraAtiva}</span>
            <span title="Versão publicada que este navegador carregou. Se não bater com a última publicada, recarregue com Ctrl+Shift+R."
              style={{fontSize:9,opacity:0.45,whiteSpace:"nowrap"}}>v{VERSAO_APP}</span>
          </div>
          <div style={{display:"flex",gap:6,alignItems:"center",flexWrap:"wrap"}}>
            <SyncBadge/>
            {(appView==="prog_verao"||appView==="prog_inv") && (
              <button onClick={gerarCotacao} style={{padding:"6px 12px",background:"#2e7d32",border:"none",borderRadius:6,color:"#fff",fontSize:11,fontWeight:700,cursor:"pointer"}}>📋 Gerar Cotação</button>
            )}
            <button onClick={()=>printView(appView)} style={{padding:"6px 12px",background:"rgba(255,255,255,0.15)",border:"none",borderRadius:6,color:"#fff",fontSize:11,cursor:"pointer"}}>📄 PDF</button>
            <button onClick={()=>{if(window.confirm("Sair e voltar pra tela de acesso?"))sairDoAcesso();}} title={appRole==="equipe"?"Acesso: Equipe":"Acesso: Dono"}
              style={{padding:"6px 10px",background:"rgba(255,255,255,0.1)",border:"none",borderRadius:6,color:"#fff",fontSize:11,cursor:"pointer"}}>
              {appRole==="equipe"?"👷":"🔑"} Sair
            </button>
          </div>
        </div>
        {gerarCotMsg && (
          <div style={{padding:"6px 16px",background:"rgba(46,125,50,0.9)",color:"#fff",fontSize:11,textAlign:"center"}}>
            ✓ Cotação atualizada: {gerarCotMsg.adub} adubo(s), {gerarCotMsg.sem} semente(s) e {gerarCotMsg.ins} insumo(s) novos enviados para a cotação.
            {gerarCotMsg.jaResolvidos>0 && ` ${gerarCotMsg.jaResolvidos} produto(s) com obs. "estoque" ou preço já preenchido não foram enviados.`}
          </div>
        )}
        {/* Culture sub-tabs for prog views */}
        {(appView==="prog_verao"||appView==="prog_inv") && (
          <div style={{display:"flex",gap:4,padding:"4px 16px 6px",overflowX:"auto"}}>
            {Object.entries(data).map(([nome,c])=>(
              <div key={nome} style={{display:"flex",alignItems:"center",gap:2}}>
                <button onClick={()=>setActiveCulture(nome)}
                  style={{padding:"4px 12px",background:activeCulture===nome?"rgba(255,255,255,0.25)":"transparent",
                    border:"1px solid rgba(255,255,255,0.3)",borderRadius:16,color:"#fff",fontSize:11,
                    fontWeight:activeCulture===nome?700:400,cursor:"pointer",
                    opacity:c.ativo?1:0.4}}>
                  {nome} {c.ativo?"":"(inativo)"}
                </button>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* ── SIDEBAR (gaveta) ── */}
      {sidebarOpen && (
        <div onClick={()=>setSidebarOpen(false)} style={{position:"fixed",inset:0,background:"rgba(0,0,0,0.5)",zIndex:290}}/>
      )}
      <div style={{position:"fixed",top:0,left:0,bottom:0,width:270,background:temaEscuro?"#15130F":"#0d1f14",zIndex:291,
          transform:sidebarOpen?"translateX(0)":"translateX(-105%)",transition:"transform 0.25s ease",
          overflowY:"auto",boxShadow:"4px 0 24px rgba(0,0,0,0.35)"}}>
        <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",padding:"16px 16px 12px",borderBottom:"1px solid rgba(255,255,255,0.1)"}}>
          <span style={{fontSize:17,fontWeight:800,color:"#fff",letterSpacing:-0.2}}>{temaEscuro ? <>GC <span style={{color:"#D9774A"}}>Agro</span></> : "🌿 GC Agro"}</span>
          <button onClick={()=>setSidebarOpen(false)} aria-label="Fechar menu"
            style={{background:"rgba(255,255,255,0.1)",border:"none",borderRadius:6,color:"#fff",width:30,height:30,fontSize:15,cursor:"pointer"}}>✕</button>
        </div>
        <div style={{padding:"10px 10px 24px"}}>
          {(()=>{
            // Menu enxuto: o que tem versão Verão e Inverno vira UMA linha com dois botões lado a lado.
            const ir = id => { setAppView(id); setSidebarOpen(false); };
            const corV = temaEscuro ? "#D9774A" : "#2e7d32", corI = temaEscuro ? "#A3AD5F" : "#b8860b";
            const cabecalho = g => <div key={"g"+g} style={{padding:"14px 10px 5px",fontSize:10,letterSpacing:2,textTransform:"uppercase",color:temaEscuro?"#A39C8F":"#5a8a6a"}}>{g}</div>;
            const item = t => {
              const active = appView===t.id;
              return (
                <button key={t.id} onClick={()=>ir(t.id)}
                  style={{display:"flex",alignItems:"center",gap:10,width:"100%",textAlign:"left",padding:"10px 12px",marginBottom:2,
                    background:active?"rgba(255,255,255,0.10)":"transparent",border:"none",borderRadius:8,boxShadow:active&&temaEscuro?"inset 3px 0 0 #D9774A":"none",
                    color:"#fff",fontSize:13,fontWeight:active?700:400,cursor:"pointer",fontFamily:"inherit"}}>
                  <Icon name={t.icon} size={15}/><span>{t.label}</span>
                </button>
              );
            };
            const pilula = (id, txt, cor) => {
              const active = appView===id;
              return (
                <button key={id} data-menu={id} onClick={()=>ir(id)}
                  style={{flex:1,padding:"8px 6px",borderRadius:8,cursor:"pointer",fontFamily:"inherit",fontSize:12,fontWeight:700,
                    background:active?cor:"rgba(255,255,255,0.06)",border:`1px solid ${active?cor:"rgba(255,255,255,0.12)"}`,
                    color:active?(temaEscuro?"#15130F":"#fff"):"#fff"}}>{txt}</button>
              );
            };
            const par = (rotulo, icone, idV, idI) => (
              <div key={idV} style={{display:"flex",alignItems:"center",gap:8,padding:"4px 4px 4px 12px",marginBottom:2}}>
                {rotulo && <div style={{display:"flex",alignItems:"center",gap:10,flex:"0 0 104px",color:"#fff",fontSize:13,minWidth:0}}><Icon name={icone} size={15}/><span style={{overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>{rotulo}</span></div>}
                <div style={{display:"flex",gap:6,flex:1}}>{pilula(idV,"Verão",corV)}{pilula(idI,"Inverno",corI)}</div>
              </div>
            );
            if (appRole==="equipe") return MAIN_TABS.filter(t=>EQUIPE_VIEWS.includes(t.id)).map(item);
            const porId = Object.fromEntries(MAIN_TABS.map(t=>[t.id,t]));
            const pares = new Set(["resumo_verao","resumo_inv","prog_verao","prog_inv","plan_verao","plan_inv","ts_verao","ts_inv",
              "cot_verao_adub","cot_inv_adub","cot_verao_sem","cot_inv_sem","cot_verao_ins","cot_inv_ins"]);
            return (<>
              {item(porId.dashboard)}
              {cabecalho("Resumos")}
              {par(null, "trend", "resumo_verao", "resumo_inv")}
              {cabecalho("Programação")}
              {par(null, "sprout", "prog_verao", "prog_inv")}
              {cabecalho("Planejamento")}
              {par("Plano", "map", "plan_verao", "plan_inv")}
              {par("TS / Kit Sulco", "wheat", "ts_verao", "ts_inv")}
              {cabecalho("Cotação")}
              {par("Adubação", "sprout", "cot_verao_adub", "cot_inv_adub")}
              {par("Sementes", "wheat", "cot_verao_sem", "cot_inv_sem")}
              {par("Insumos", "coin", "cot_verao_ins", "cot_inv_ins")}
              {[["Colheita e comercial",["colheita","vendas","compras"]],
                ["Financeiro",["financeiro","comissoes"]],
                ["Estoques",["insumos","pecas"]],
                ["Fazenda e cadastros",["chuva","fornecedores","safras","backup"]]].map(([g,ids])=>(
                <React.Fragment key={g}>{cabecalho(g)}{ids.filter(id=>porId[id]).map(id=>item(porId[id]))}</React.Fragment>
              ))}
              {MAIN_TABS.filter(t=>t.id!=="dashboard" && !pares.has(t.id) && !["colheita","vendas","compras","pecas","insumos","financeiro","comissoes","chuva","fornecedores","safras","backup"].includes(t.id)).map(item)}
            </>);
          })()}
          <button data-trocar-tema onClick={trocarTema}
            style={{display:"flex",alignItems:"center",gap:10,width:"100%",textAlign:"left",padding:"10px 12px",marginTop:16,background:"rgba(255,255,255,0.06)",border:"1px solid rgba(255,255,255,0.12)",borderRadius:8,color:"#fff",fontSize:13,cursor:"pointer",fontFamily:"inherit"}}>
            <span>{temaEscuro ? "☀️" : "🌙"}</span><span>{temaEscuro ? "Usar tela clara" : "Usar tela escura"}</span>
          </button>
        </div>
      </div>

      {/* ══════════════════════════════════════════════════════
          DASHBOARD
      ══════════════════════════════════════════════════════ */}
      {appView==="dashboard" && (()=>{
        const culturasVerao = summaryVerao.filter(c=>c.ativo);
        const culturasInverno = summaryInverno.filter(c=>c.ativo);
        const totalVerao = culturasVerao.reduce((s,c)=>s+c.area,0);
        const totalInverno = culturasInverno.reduce((s,c)=>s+c.area,0);
        const areaTotal = totalVerao + totalInverno;
        const pctVerao = areaTotal>0 ? (totalVerao/areaTotal)*100 : 50;
        const pctInverno = 100-pctVerao;

        const NAV_CARDS = [
          { id:"resumo_verao",label:"Resumo Verão",          icon:"trend",   color:"#1a5c2e", group:"Resumos" },
          { id:"resumo_inv",  label:"Resumo Inverno",        icon:"trend",   color:"#9c6b1f", group:"Resumos" },
          { id:"prog_verao",  label:"Programação Verão",     icon:"sprout",  color:"#1a5c2e", group:"Programação" },
          { id:"prog_inv",    label:"Programação Inverno",   icon:"wheat",   color:"#9c6b1f", group:"Programação" },
          { id:"plan_verao",  label:"Planejamento Verão",    icon:"map",     color:"#1565C0", group:"Planejamento" },
          { id:"plan_inv",    label:"Planejamento Inverno",  icon:"map",     color:"#1565C0", group:"Planejamento" },
          { id:"ts_verao",    label:"TS / Kit Sulco Verão",  icon:"wheat",   color:"#1a5c2e", group:"Planejamento" },
          { id:"ts_inv",      label:"TS / Kit Sulco Inverno",icon:"wheat",   color:"#9c6b1f", group:"Planejamento" },
          { id:"colheita",    label:"Colheita",              icon:"wheat",   color:"#2e7d32", group:"Operação" },
          { id:"vendas",      label:"Vendas",                icon:"trend",   color:"#1565C0", group:"Operação" },
          { id:"compras",     label:"Compras",               icon:"cart",    color:"#00695c", group:"Operação" },
          { id:"pecas",       label:"Estoque de Peças",      icon:"bolt",    color:"#5d4037", group:"Operação" },
          { id:"insumos",     label:"Estoque de Insumos",    icon:"flask",   color:"#334155", group:"Operação" },
          { id:"financeiro",  label:"Operações Financeiras", icon:"chart",   color:"#4527A0", group:"Financeiro" },
          { id:"comissoes",   label:"Comissões",             icon:"percent", color:"#8d6e63", group:"Financeiro" },
          { id:"chuva",       label:"Pluviometria",          icon:"drop",    color:"#0288D1", group:"Registros" },
          { id:"fornecedores",label:"Fornecedores",          icon:"users",   color:"#1565C0", group:"Registros" },
          { id:"safras",      label:"Safras",                icon:"folder",  color:"#37474f", group:"Registros" },
          { id:"backup",      label:"Backup",                icon:"save",    color:"#455a64", group:"Registros" },
        ];
        const NAV_GROUPS = ["Resumos","Programação","Planejamento","Operação","Financeiro","Registros"]
          .map(group=>({ group, items: NAV_CARDS.filter(nc=>nc.group===group) }));

        const CARD = {background:"var(--t-bg-ffffff, #fff)",border:"1px solid var(--t-bd-e0e4d6, #e0e4d6)",borderRadius:10,boxShadow:"0 1px 2px rgba(18,24,15,0.05), 0 10px 26px -16px rgba(18,24,15,0.22)"};
        const EYEBROW = {fontSize:11,fontWeight:700,letterSpacing:1.2,textTransform:"uppercase",color:"var(--t-fg-8b9a80, #8b9a80)"};
        const safraLabel = safraAtiva.replace(/\b(Safra|Verão|Inverno)\b/gi,"").replace(/\s+/g," ").trim();

        return (
          <div>
            <div style={{display:"flex",justifyContent:"flex-end",padding:"10px 16px 0"}}>
              <button data-relatorio-socios="1" onClick={gerarRelatorioSocios}
                title="Baixa um PDF com áreas, custos, compras e pagamentos, lavoura e resultado da safra atual — pra apresentar aos sócios"
                style={{padding:"8px 16px",background:"var(--t-bg-1a5c2e, #1a5c2e)",border:"none",borderRadius:8,color:"#fff",fontSize:13,fontWeight:700,cursor:"pointer",boxShadow:"0 2px 6px rgba(0,0,0,0.15)"}}>📊 Relatório para os sócios (PDF)</button>
            </div>
            {/* faixa escura de indicadores, largura total */}
            <div style={{background:"linear-gradient(165deg,#0d1712 0%,#101c15 100%)",position:"relative"}}>
              <div style={{height:2,background:"linear-gradient(90deg,#3fae6c,#9c6b1f 65%,#9c6b1f 100%)"}}/>
              <div style={{padding:"24px 16px 22px",display:"flex",alignItems:"stretch",flexWrap:"wrap"}}>
                <div style={{width:"100%",marginBottom:18}}>
                  <div style={{fontSize:11,fontWeight:600,letterSpacing:1.5,textTransform:"uppercase",color:"var(--t-fg-8ba190, #8ba190)"}}>Resumo da safra</div>
                  <div style={{fontFamily:"Manrope,ui-sans-serif,sans-serif",fontSize:20,fontWeight:700,color:"#f3faf5",letterSpacing:-0.2}}>
                    Olá — <span style={{color:"var(--t-fg-3fae6c, #3fae6c)"}}>{safraLabel}</span> está em andamento
                  </div>
                </div>

                <div style={{flex:"1 1 160px",minWidth:0,padding:"0 26px 0 0"}}>
                  <div style={{display:"flex",alignItems:"center",gap:8,marginBottom:11,color:"var(--t-fg-c3d0c5, #c3d0c5)"}}>
                    <span style={{width:22,height:22,borderRadius:6,display:"flex",alignItems:"center",justifyContent:"center",background:"rgba(255,255,255,0.07)",flexShrink:0}}><Icon name="crop" size={12}/></span>
                    <span style={{fontSize:11.5,color:"var(--t-fg-93a596, #93a596)"}}>Área total (ativas)</span>
                  </div>
                  <div className="dash-num" style={{fontSize:"clamp(20px,6vw,32px)",fontWeight:700,letterSpacing:-0.8,color:"#f3faf5",overflowWrap:"anywhere"}}>
                    {fmtN(areaTotal,1)}<span style={{fontSize:14,fontWeight:500,color:"var(--t-fg-71877a, #71877a)",marginLeft:3,fontFamily:"inherit"}}>ha</span>
                  </div>
                </div>
                <div style={{flex:"1.4 1 200px",minWidth:0,padding:"0 26px",borderLeft:"1px solid #28382f"}}>
                  <div style={{display:"flex",alignItems:"center",gap:8,marginBottom:11}}>
                    <span style={{width:22,height:22,borderRadius:6,display:"flex",alignItems:"center",justifyContent:"center",background:"rgba(255,255,255,0.07)",color:"var(--t-fg-c3d0c5, #c3d0c5)",flexShrink:0}}><Icon name="coin" size={12}/></span>
                    <span style={{fontSize:11.5,color:"var(--t-fg-93a596, #93a596)"}}>Custo insumos (Verão + Inverno)</span>
                  </div>
                  <div className="dash-num" style={{fontSize:"clamp(16px,4.2vw,28px)",fontWeight:700,letterSpacing:-0.8,color:"#f3faf5",overflowWrap:"anywhere"}}>{fmt(refInsumosSafraAtiva)}</div>
                </div>
                <div style={{flex:"1 1 160px",minWidth:0,padding:"0 26px",borderLeft:"1px solid #28382f"}}>
                  <div style={{display:"flex",alignItems:"center",gap:8,marginBottom:11}}>
                    <span style={{width:22,height:22,borderRadius:6,display:"flex",alignItems:"center",justifyContent:"center",background:"rgba(255,255,255,0.07)",color:"var(--t-fg-c3d0c5, #c3d0c5)",flexShrink:0}}><Icon name="wheat" size={12}/></span>
                    <span style={{fontSize:11.5,color:"var(--t-fg-93a596, #93a596)"}}>Colhido até agora</span>
                  </div>
                  <div className="dash-num" style={{fontSize:"clamp(20px,6vw,32px)",fontWeight:700,letterSpacing:-0.8,color:"var(--t-fg-3fae6c, #3fae6c)",overflowWrap:"anywhere"}}>
                    {fmtN(colheitaTotais.totalSacas,1)}<span style={{fontSize:14,fontWeight:500,color:"var(--t-fg-71877a, #71877a)",marginLeft:3,fontFamily:"inherit"}}>sc</span>
                  </div>
                  <div className="dash-num" style={{fontSize:12,color:"var(--t-fg-71877a, #71877a)",marginTop:6}}>{fmtN(colheitaTotais.media,1)} sc/ha média</div>
                </div>

                {areaTotal>0 && (
                  <div style={{flex:"1 1 200px",minWidth:0,padding:"0 0 0 26px",borderLeft:"1px solid #28382f",display:"flex",alignItems:"center",gap:16}}>
                    <div style={{position:"relative",width:64,height:64,flexShrink:0}}>
                      <svg viewBox="0 0 42 42" width={64} height={64}>
                        <circle cx="21" cy="21" r="15.9155" fill="transparent" stroke="rgba(255,255,255,0.08)" strokeWidth="3.4"/>
                        <circle cx="21" cy="21" r="15.9155" fill="transparent" stroke="#3fae6c" strokeWidth="3.4"
                          strokeDasharray={`${pctVerao} ${100-pctVerao}`} strokeDashoffset="25"/>
                        <circle cx="21" cy="21" r="15.9155" fill="transparent" stroke="#9c6b1f" strokeWidth="3.4"
                          strokeDasharray={`${pctInverno} ${100-pctInverno}`} strokeDashoffset={25-pctVerao}/>
                      </svg>
                      <div style={{position:"absolute",inset:0,display:"flex",flexDirection:"column",alignItems:"center",justifyContent:"center"}}>
                        <b className="dash-num" style={{fontSize:14,fontWeight:600,color:"#f3faf5",lineHeight:1}}>{Math.round(pctVerao)}/{Math.round(pctInverno)}</b>
                        <span style={{fontSize:8.5,color:"var(--t-fg-7f9184, #7f9184)",letterSpacing:0.3,marginTop:2}}>V · I</span>
                      </div>
                    </div>
                    <div style={{display:"flex",flexDirection:"column",gap:6}}>
                      <div style={{display:"flex",alignItems:"center",gap:7,fontSize:11.5,color:"var(--t-fg-c3d0c5, #c3d0c5)"}}>
                        <span style={{width:7,height:7,borderRadius:2,background:"#3fae6c",display:"inline-block"}}/>Verão <b className="dash-num" style={{color:"#f3faf5",fontWeight:600}}>{fmtN(totalVerao,1)} ha</b>
                      </div>
                      <div style={{display:"flex",alignItems:"center",gap:7,fontSize:11.5,color:"var(--t-fg-c3d0c5, #c3d0c5)"}}>
                        <span style={{width:7,height:7,borderRadius:2,background:"#9c6b1f",display:"inline-block"}}/>Inverno <b className="dash-num" style={{color:"#f3faf5",fontWeight:600}}>{fmtN(totalInverno,1)} ha</b>
                      </div>
                    </div>
                  </div>
                )}
              </div>
            </div>

            <div style={{padding:"16px"}}>
              <div style={{...EYEBROW,marginBottom:12,marginTop:10}}>Área plantada por cultura</div>
              <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fit,minmax(280px,1fr))",gap:14,marginBottom:22}}>
                {[{titulo:"Verão", culturas:culturasVerao.filter(c=>c.area>0), total:totalVerao, cores:CULTURE_COLORS_VERAO, swatch:"#1a5c2e"},
                  {titulo:"Inverno", culturas:culturasInverno.filter(c=>c.area>0), total:totalInverno, cores:CULTURE_COLORS_INVERNO, swatch:"#9c6b1f"}].map(s=>(
                  <div key={s.titulo} style={{...CARD,padding:"18px 20px 6px"}}>
                    <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",marginBottom:14}}>
                      <div style={{display:"flex",alignItems:"center",gap:8,fontSize:14,fontWeight:600,color:"var(--t-fg-12180f, #12180f)"}}>
                        <span style={{width:9,height:9,borderRadius:3,background:s.swatch,display:"inline-block"}}/>{s.titulo}
                      </div>
                      <div style={{fontSize:12,color:"var(--t-fg-57654a, #57654a)"}}>total <b className="dash-num" style={{color:"var(--t-fg-12180f, #12180f)",fontWeight:600}}>{fmtN(s.total,1)} ha</b></div>
                    </div>
                    {s.culturas.length===0 && <div style={{fontSize:12,color:"var(--t-fg-bbbbbb, #bbb)",paddingBottom:14}}>Nenhuma cultura com área.</div>}
                    {s.culturas.length>0 && (
                      <div style={{height:10,borderRadius:5,overflow:"hidden",display:"flex",background:"var(--t-bg-eef0e6, #eef0e6)",marginBottom:4}}>
                        {s.culturas.map(c=>{
                          const cc = s.cores[c.name]||{bg:"#546e7a"};
                          const pct = s.total>0 ? (c.area/s.total)*100 : 0;
                          return <span key={c.name} style={{height:"100%",width:`${pct}%`,background:cc.bg}}/>;
                        })}
                      </div>
                    )}
                    {s.culturas.map((c,i)=>{
                      const cc = s.cores[c.name]||{bg:"#546e7a"};
                      const pct = s.total>0 ? (c.area/s.total)*100 : 0;
                      return (
                        <div key={c.name} style={{display:"flex",alignItems:"center",justifyContent:"space-between",padding:"7px 0",borderTop:i===0?"none":"1px solid var(--t-bd-e0e4d6, #e0e4d6)",fontSize:12.5}}>
                          <div style={{display:"flex",alignItems:"center",gap:8}}>
                            <span style={{width:8,height:8,borderRadius:2,background:cc.bg,display:"inline-block",flexShrink:0}}/>
                            <span style={{fontWeight:600,color:"var(--t-fg-12180f, #12180f)"}}>{c.name}</span>
                          </div>
                          <div style={{display:"flex",alignItems:"center",gap:10}}>
                            <span className="dash-num" style={{color:"var(--t-fg-57654a, #57654a)"}}>{fmtN(c.area,1)} ha</span>
                            <span className="dash-num" style={{fontSize:11,color:"var(--t-fg-8b9a80, #8b9a80)",minWidth:34,textAlign:"right"}}>{Math.round(pct)}%</span>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                ))}
              </div>

              <div style={{...EYEBROW,marginBottom:2}}>Acesso rápido</div>
              {NAV_GROUPS.map(g=>(
                <div key={g.group} style={{marginBottom:22}}>
                  <div style={{display:"flex",alignItems:"baseline",gap:8,marginTop:14,marginBottom:9}}>
                    <span style={{fontSize:11,fontWeight:600,letterSpacing:0.7,textTransform:"uppercase",color:"var(--t-fg-8b9a80, #8b9a80)"}}>{g.group}</span>
                    <span style={{flex:1,height:1,background:"var(--t-bg-e0e4d6, #e0e4d6)"}}/>
                  </div>
                  <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fill,minmax(180px,1fr))",gap:10}}>
                    {g.items.map(nc=>(
                      <button key={nc.id} onClick={()=>setAppView(nc.id)} className="dash-tile"
                        style={{...CARD,padding:"12px 13px",textAlign:"left",cursor:"pointer",display:"flex",alignItems:"center",gap:11,fontFamily:"inherit",color:"inherit"}}>
                        <span style={{width:32,height:32,borderRadius:8,display:"flex",alignItems:"center",justifyContent:"center",background:hexA(nc.color,0.12),color:nc.color,flexShrink:0}}><Icon name={nc.icon}/></span>
                        <span style={{fontSize:12.5,fontWeight:600,lineHeight:1.25,color:"var(--t-fg-12180f, #12180f)",flex:1}}>{nc.label}</span>
                      </button>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          </div>
        );
      })()}

      {/* ══════════════════════════════════════════════════════
          PROGRAMAÇÃO
      ══════════════════════════════════════════════════════ */}
      {(appView==="prog_verao"||appView==="prog_inv") && (
        <div style={{padding:"16px 12px"}}>
          {preencherIAMsg && (
            <div style={{background:preencherIAMsg.erro?"var(--t-bg-fff3e0, #fff3e0)":"var(--t-bg-e0f2f1, #e0f2f1)",border:"1px solid "+(preencherIAMsg.erro?"#ffb74d":"#80cbc4"),borderRadius:8,padding:"10px 14px",marginBottom:12,fontSize:12,color:"var(--t-fg-00695c, #00695c)"}}>
              {preencherIAMsg.erro ? <span style={{color:"var(--t-fg-e65100, #e65100)"}}>⚠ {preencherIAMsg.erro}</span>
               : preencherIAMsg.importados != null ? <span>✓ {preencherIAMsg.importados} produto(s) importado(s) da planilha.</span>
               : preencherIAMsg.limpos != null ? <span>↩ {preencherIAMsg.limpos} ingrediente(s) ativo(s) automático(s) apagado(s).</span>
               : (<>
                ✓ {preencherIAMsg.preenchidos} ingrediente(s) ativo(s) preenchido(s).
                {preencherIAMsg.naoAchados.length>0 && (
                  <div style={{color:"var(--t-fg-888888, #888)",marginTop:4}}>
                    Sem correspondência ({preencherIAMsg.naoAchados.length}): {preencherIAMsg.naoAchados.slice(0,12).join(", ")}
                    {preencherIAMsg.naoAchados.length>12 ? "…" : ""}
                  </div>
                )}
              </>)}
            </div>
          )}
          {/* Culture header */}
          <div style={{background:"var(--t-bg-ffffff, #fff)",borderRadius:10,padding:"14px 18px",marginBottom:14,display:"flex",alignItems:"center",gap:16,boxShadow:"0 1px 4px rgba(0,0,0,0.08)",flexWrap:"wrap"}}>
            <div style={{display:"flex",alignItems:"center",gap:10}}>
              <div style={{width:10,height:32,background:colors.bg,borderRadius:3}}/>
              <div>
                <div style={{fontSize:11,color:"var(--t-fg-888888, #888)",textTransform:"uppercase",letterSpacing:1}}>Cultura</div>
                <div style={{fontSize:20,fontWeight:800,color:colors.bgTxt}}>{activeCulture}</div>
              </div>
            </div>
            <div style={{borderLeft:"1px solid var(--t-bd-eeeeee, #eee)",paddingLeft:16}}>
              <div style={{fontSize:11,color:"var(--t-fg-888888, #888)"}}>Área total</div>
              {editingArea
                ? <input autoFocus type="number" defaultValue={culture.area} step="0.5"
                    style={{fontSize:17,fontWeight:700,color:colors.bgTxt,border:"2px solid "+colors.badge,borderRadius:4,width:90,padding:"2px 6px"}}
                    onBlur={e=>{updateArea(e.target.value);setEditingArea(false);}}
                    onKeyDown={e=>{if(e.key==="Enter")e.target.blur();}}/>
                : <div style={{fontSize:18,fontWeight:700,color:colors.bgTxt,cursor:"pointer"}} onClick={()=>setEditingArea(true)}>{fmtN(culture.area)} ha ✏</div>
              }
              {(() => {
                const ap = areaDoPlanoOuNull(activeCulture, culture, isVerao ? areasPlanoVerao : areasPlanoInverno);
                if (ap == null || Math.abs(ap - (Number(culture.area)||0)) < 0.05) return null;
                return (
                  <div style={{marginTop:4,padding:"4px 8px",background:"#fff8e1",border:"1px solid #f0c36d",borderRadius:7,fontSize:11,color:"#8a6410"}}>
                    ⚠ Plano de Campo: <b>{fmtN(ap)} ha</b>{" "}
                    <button onClick={()=>{ if (!window.confirm(`Trocar a área de ${activeCulture} de ${fmtN(culture.area)} ha para ${fmtN(ap)} ha (Plano de Campo)?\n\nAs quantidades dos produtos acompanham (menos os que você ajustou pra outra área).`)) return; setData(d => ({ ...d, [activeCulture]: culturaComAreaGC(d[activeCulture], ap) })); }}
                      style={{marginLeft:4,padding:"2px 8px",background:"#f0c36d",border:"none",borderRadius:6,color:"#3a2a00",fontSize:11,fontWeight:700,cursor:"pointer"}}>Usar área do Plano</button>
                  </div>
                );
              })()}
            </div>
            <div style={{borderLeft:"1px solid var(--t-bd-eeeeee, #eee)",paddingLeft:16}}>
              <div style={{fontSize:11,color:"var(--t-fg-888888, #888)"}}>Kg semente/ha</div>
              {editingKgSemente
                ? <input autoFocus type="number" defaultValue={culture.kgSemente||0} step="0.5"
                    style={{fontSize:17,fontWeight:700,color:colors.bgTxt,border:"2px solid "+colors.badge,borderRadius:4,width:70,padding:"2px 6px"}}
                    onBlur={e=>{updateKgSemente(e.target.value);setEditingKgSemente(false);}}
                    onKeyDown={e=>{if(e.key==="Enter")e.target.blur();}}/>
                : <div style={{fontSize:18,fontWeight:700,color:colors.bgTxt,cursor:"pointer"}} onClick={()=>setEditingKgSemente(true)} title="Usado no cálculo de quantidade do Tratamento de Sementes (TS)">{fmtN(culture.kgSemente||0)} ✏</div>
              }
            </div>
            <div data-cab-insumos="1" style={{borderLeft:"1px solid var(--t-bd-eeeeee, #eee)",paddingLeft:16}}><div style={{fontSize:11,color:"var(--t-fg-888888, #888)"}} title="Sementes, TS, kit sulco, herbicidas, foliares, fungicidas, inseticidas e óleos/adjuvantes — sem a adubação">Insumos/ha</div><div style={{fontSize:16,fontWeight:700,color:colors.bgTxt}}>{fmt(culture.area>0?insumoSemAdubTotal/culture.area:0)}</div></div>
            <div data-cab-adubacao="1" style={{borderLeft:"1px solid var(--t-bd-eeeeee, #eee)",paddingLeft:16}}><div style={{fontSize:11,color:"var(--t-fg-888888, #888)"}}>Adubação/ha</div><div style={{fontSize:16,fontWeight:700,color:colors.bgTxt}}>{fmt(culture.area>0?adubacaoTotal/culture.area:0)}</div></div>
            <div style={{borderLeft:"1px solid var(--t-bd-eeeeee, #eee)",paddingLeft:16}}><div style={{fontSize:11,color:"var(--t-fg-888888, #888)"}}>Custo total/ha</div><div style={{fontSize:16,fontWeight:700,color:colors.bgTxt}}>{fmt(totalHa)}</div></div>
            <div style={{marginLeft:"auto",display:"flex",gap:8}}>
              <button onClick={preencherIngredientesAtivos} title="Preenche o Ingrediente Ativo dos produtos que estão sem, consultando o catálogo do Agrofit e o estoque. Só preenche quando tem certeza do nome; não mexe no que já está preenchido."
                style={{padding:"6px 12px",background:"var(--t-bg-e0f2f1, #e0f2f1)",border:"none",borderRadius:6,color:"var(--t-fg-00695c, #00695c)",fontSize:11,cursor:"pointer"}}>🧪 Preencher I.A.</button>
              {semPrecoRef>0 && (
                <button data-preencher-preco onClick={preencherPrecoRef} title="Preenche o preço de referência dos produtos que estão sem, pelo preço médio pago em Compras (ou pelo preço do mesmo produto em outra cultura). Não troca preço já preenchido."
                  style={{padding:"6px 12px",background:"var(--t-bg-fff3e0, #fff3e0)",border:"none",borderRadius:6,color:"var(--t-fg-e65100, #e65100)",fontSize:11,cursor:"pointer"}}>💲 Preencher preço ref. ({semPrecoRef})</button>
              )}
              {iaAutomaticos>0 && (
                <button onClick={()=>limparIAAutomaticos(false)} title="Apaga só os ingredientes ativos que o botão preencheu. O que você digitou ou corrigiu à mão fica."
                  style={{padding:"6px 12px",background:"var(--t-bg-fff3e0, #fff3e0)",border:"none",borderRadius:6,color:"var(--t-fg-e65100, #e65100)",fontSize:11,cursor:"pointer"}}>↩ Limpar I.A. automáticos ({iaAutomaticos})</button>
              )}
              {iaPreenchidos>0 && (
                <button onClick={()=>limparIAAutomaticos(true)} title="Apaga o ingrediente ativo de TODOS os produtos desta safra — inclusive os preenchidos pela versão antiga do botão, que não ficaram marcados."
                  style={{padding:"6px 12px",background:"none",border:"1px solid var(--t-bd-ef9a9a, #ef9a9a)",borderRadius:6,color:"var(--t-fg-c62828, #c62828)",fontSize:11,cursor:"pointer"}}>🧹 Limpar todos os I.A. ({iaPreenchidos})</button>
              )}
              <button data-importar onClick={()=>setShowImportModal(true)} title="Importa produtos de outra cultura do app ou de uma planilha" style={{padding:"6px 12px",background:"var(--t-bg-e3f2fd, #e3f2fd)",border:"none",borderRadius:6,color:"var(--t-fg-1565c0, #1565C0)",fontSize:11,cursor:"pointer"}}>📥 Importar</button>
              <button onClick={exportarProgramacaoPlanilha}
                title="Baixa a programação desta safra (todas as culturas) em planilha, no mesmo formato que a importação entende"
                style={{padding:"6px 12px",background:"var(--t-bg-e8eaf6, #e8eaf6)",border:"none",borderRadius:6,color:"var(--t-fg-3949ab, #3949ab)",fontSize:11,cursor:"pointer"}}>📤 Exportar planilha</button>
              <button onClick={()=>toggleCultura(activeCulture)} style={{padding:"6px 12px",background:culture.ativo?"var(--t-bg-ffebee, #ffebee)":"var(--t-bg-e8f5e9, #e8f5e9)",border:"none",borderRadius:6,color:culture.ativo?"var(--t-fg-c62828, #c62828)":"var(--t-fg-2e7d32, #2e7d32)",fontSize:11,cursor:"pointer"}}>
                {culture.ativo?"⏸ Desativar":"▶ Ativar"}
              </button>
              <button onClick={()=>deleteCultura(activeCulture)} style={{padding:"6px 12px",background:"var(--t-bg-ffebee, #ffebee)",border:"none",borderRadius:6,color:"var(--t-fg-c62828, #c62828)",fontSize:11,cursor:"pointer"}}>🗑 Remover</button>
            </div>
          </div>

          {/* Como ver a Programação no celular: cartões (resumo, sem rolar pro lado) ou a tabela
              inteira com rolagem lateral. A escolha fica guardada no aparelho. */}
          {isMobile && (
            <div style={{display:"flex",alignItems:"center",justifyContent:"flex-end",gap:6,margin:"2px 0 10px"}}>
              <div style={{display:"flex",alignItems:"center",gap:6,background:"var(--t-bg-ffffff, #fff)",borderRadius:18,padding:"4px 6px 4px 12px",boxShadow:"0 1px 4px rgba(0,0,0,0.15)"}}>
                <span style={{fontSize:11,color:"var(--t-fg-777777, #777)"}}>Ver como</span>
                {[{id:"cartoes",txt:"🗂 Cartões"},{id:"tabela",txt:"📊 Tabela"}].map(op=>(
                  <button key={op.id} onClick={()=>setProgMobileView(op.id)}
                    style={{padding:"5px 12px",borderRadius:14,fontSize:11,fontWeight:progMobileView===op.id?700:400,cursor:"pointer",
                      background:progMobileView===op.id?colors.bg:"var(--t-bg-f1f1f1, #f1f1f1)",
                      color:progMobileView===op.id?"#fff":"var(--t-fg-666666, #666)",border:"none"}}>{op.txt}</button>
                ))}
              </div>
            </div>
          )}

          {/* Categories */}
          {(culture.categories||[]).map((cat,catIdx)=>{
            const isOpen = expandedCats[activeCulture+catIdx]!==false;
            const catTotal = catTotals[catIdx]||0;
            const icon = CAT_ICONS[cat.name]||"📦";
            const showIA = ["Herbicidas - Dessecação e Pós","Fungicidas","Inseticidas"].includes(cat.name);
            const isTS = cat.name === "TS";
            // Sementes não usa mais dose × área: Quantidade é lançada direto (manual ou somada
            // dos lançamentos de Compras) e Total = Quantidade × Preço, sem a Dose (que já não
            // significa mais nada aqui) nem a Área (que fica só como referência pro R$/ha).
            const isSementes = cat.name === "Sementes";
            const progHeaders = ["Produto", ...(showIA?["I.A."]:[]), ...(isSementes?[]:["Dose"]), ...(isTS?["Kg semente/ha"]:[]), "Área(ha)","Qtd","Unid.","Fase","Obs","Ref.(R$)","Compra(R$)","Total","R$/ha","Revenda","Venc.",""];
            const addRowFields = ["produto", ...(showIA?["ingrediente_ativo"]:[]), ...(isSementes?[]:["dose"]), ...(isTS?["kgHa"]:[]), "area",null,null,"fase","obs","preco_unit",null,null,null,"revenda","vencimento"];
            // table-layout:fixed com largura 100% + colunas em porcentagem (PROG_COL_PCT) obriga
            // cada tabela a caber exatamente na largura da tela, sem barra de rolagem, mantendo a
            // mesma coluna (ex: Venc.) na mesma posição relativa em todas as categorias. A
            // diferença de quem não tem I.A./Dose/Kg semente/ha entra na coluna Obs, que só cresce.
            const progTableWidth = progHeaders.reduce((s,h)=>s+(PROG_COL_W[h]||0),0);
            const obsColPct = ((PROG_COL_W["Obs"] + (PROG_MAX_TABLE_WIDTH - progTableWidth)) / PROG_MAX_TABLE_WIDTH * 100) + "%";
            // Modo tabela no celular: largura em pixel + rolagem lateral, com a coluna Produto
            // grudada na esquerda pra não perder de vista de qual produto é a linha.
            const tabelaMobile = (isMobile && progMobileView==="tabela") || paisagemCompacta;
            const progTableWidthMobile = progHeaders.reduce((s,h)=>s+(PROG_COL_W_MOBILE[h]||0),0);
            const obsColMobile = PROG_COL_W_MOBILE["Obs"] + (PROG_MAX_TABLE_WIDTH_MOBILE - progTableWidthMobile);
            const colW = h => tabelaMobile ? (h==="Obs" ? obsColMobile : PROG_COL_W_MOBILE[h])
                                           : (h==="Obs" ? obsColPct : PROG_COL_PCT[h]);
            // Celular/tablet deitado: a tabela inteira cabe na tela, mas as colunas ficam mais
            // estreitas que no computador. Letra e espaçamento menores, e o número passa a quebrar
            // linha em vez de vazar por cima da coluna vizinha.
            const tabelaEstreita = !isMobile && !tabelaMobile && tela.w < 1000;
            const semQuebra = tabelaEstreita ? "normal" : "nowrap";
            const fonteTabela = tabelaMobile ? 12 : tabelaEstreita ? 10 : 11;
            const padCel = tabelaEstreita ? "5px 4px" : "6px 8px";
            const stickyCol = (bg) => tabelaMobile ? {position:"sticky",left:0,zIndex:1,background:bg,boxShadow:"1px 0 0 #e8e8e8"} : null;
            return (
              <div key={catIdx} style={{background:"var(--t-bg-ffffff, #fff)",borderRadius:10,overflow:"hidden",boxShadow:"0 1px 4px rgba(0,0,0,0.07)",marginBottom:10}}>
                <div onClick={()=>toggleCat(catIdx)} style={{background:colors.bg,color:"#fff",padding:isMobile?"9px 12px":"10px 16px",display:"flex",alignItems:"center",justifyContent:"space-between",flexWrap:"wrap",rowGap:4,columnGap:8,cursor:"pointer"}}>
                  <div style={{display:"flex",alignItems:"center",gap:8,minWidth:0}}>
                    <span>{icon}</span><span style={{fontWeight:700,fontSize:13}}>{cat.name}</span>
                    <span style={{background:"rgba(255,255,255,0.2)",borderRadius:10,padding:"1px 7px",fontSize:10}}>{(cat.products||[]).length}</span>
                  </div>
                  <div style={{display:"flex",alignItems:"center",gap:10,marginLeft:"auto"}}>
                    <span style={{fontSize:13,fontWeight:700}}>{fmt(catTotal)}</span>
                    <span style={{fontSize:11,opacity:0.7}}>{culture.area>0?fmt(catTotal/culture.area):"-"}/ha</span>
                    {(cat.products||[]).length>0 && (
                      <button onClick={e=>{e.stopPropagation();limparCategoria(catIdx);}}
                        title={`Apagar todos os produtos de ${cat.name} em ${activeCulture}`}
                        style={{background:"rgba(255,255,255,0.15)",border:"none",borderRadius:5,color:"#fff",fontSize:11,padding:"3px 8px",cursor:"pointer",opacity:0.85}}>🗑</button>
                    )}
                    <span>{isOpen?"▲":"▼"}</span>
                  </div>
                </div>
                {isOpen&&isMobile&&progMobileView==="cartoes"&&(
                  <div style={{padding:"10px",display:"flex",flexDirection:"column",gap:10}}>
                    {(cat.products||[]).map((p,prodIdx)=>{
                      const preco = precoEfetivo(p);
                      const qtd = isTS ? calcQtdTS(p,culture) : isSementes ? (p.qtd||0) : (p.dose>0?p.dose*p.area:p.area);
                      const total = qtd*preco;
                      const comprado = p.preco_compra>0;
                      const areaRef = isSementes ? (p.area||0) : culture.area;
                      const unidTxt = p.unidade||(isSementes?"bag":"kg");
                      const chaveProd = activeCulture+"|"+catIdx+"|"+prodIdx;
                      const aberto = !!expandedProds[chaveProd];
                      const resumo = [
                        !isSementes && p.dose>0 ? fmtN(p.dose,3)+" "+unidTxt+"/ha" : null,
                        p.area>0 ? fmtN(p.area,1)+" ha" : null,
                        qtd>0 ? fmtQtdExata(qtd)+" "+unidTxt : null,
                        (p.fase||"").trim() || null,
                      ].filter(Boolean).join(" · ");
                      return (
                        <div key={prodIdx} style={{border:"1px solid var(--t-bd-e6e6e6, #e6e6e6)",borderRadius:9,overflow:"hidden"}}>
                          {/* Linha de resumo — toque abre/fecha os campos */}
                          <div onClick={()=>toggleProd(chaveProd)}
                            style={{display:"flex",alignItems:"flex-start",gap:8,padding:"9px 10px",background:aberto?colors.light:"var(--t-bg-ffffff, #fff)",cursor:"pointer"}}>
                            <span style={{color:colors.accent,fontSize:11,marginTop:3}}>{aberto?"▾":"▸"}</span>
                            <div style={{flex:1,minWidth:0}}>
                              <div style={{display:"flex",justifyContent:"space-between",gap:8}}>
                                <span style={{fontWeight:700,fontSize:14,color:colors.accent,minWidth:0,overflowWrap:"break-word"}}>{p.produto||"—"}</span>
                                <span style={{fontWeight:700,fontSize:13,color:comprado?"var(--t-fg-2e7d32, #2e7d32)":colors.bgTxt,whiteSpace:"nowrap"}}>{fmt(total)}</span>
                              </div>
                              <div style={{display:"flex",justifyContent:"space-between",gap:8,marginTop:2}}>
                                <span style={{fontSize:11,color:"var(--t-fg-888888, #888)",minWidth:0,overflowWrap:"break-word"}}>{resumo||"—"}</span>
                                <span style={{fontSize:11,color:"var(--t-fg-888888, #888)",whiteSpace:"nowrap"}}>{areaRef>0?fmt(total/areaRef):"-"}/ha</span>
                              </div>
                              {!aberto && (p.obs||"").trim() && (
                                <div style={{fontSize:11,color:"var(--t-fg-aaaaaa, #aaa)",marginTop:2,display:"-webkit-box",WebkitLineClamp:2,WebkitBoxOrient:"vertical",overflow:"hidden"}}>{p.obs}</div>
                              )}
                            </div>
                          </div>
                          {aberto && (<>
                          <div style={{display:"grid",gridTemplateColumns:"repeat(2,minmax(0,1fr))",gap:10,padding:"10px",borderTop:"1px solid var(--t-bd-eeeeee, #eee)"}}>
                            <CampoCard label="Produto" wide><EditCell catIdx={catIdx} prodIdx={prodIdx} field="produto" type="text" value={p.produto}/></CampoCard>
                            {showIA && <CampoCard label="Ingrediente ativo" wide><EditCell catIdx={catIdx} prodIdx={prodIdx} field="ingrediente_ativo" type="text" value={p.ingrediente_ativo}/></CampoCard>}
                            {!isSementes && <CampoCard label="Dose"><EditCell catIdx={catIdx} prodIdx={prodIdx} field="dose" value={fmtN(p.dose,3)}/></CampoCard>}
                            {isTS && <CampoCard label="Kg sem./ha"><EditCell catIdx={catIdx} prodIdx={prodIdx} field="kgHa" value={fmtN(p.kgHa||culture.kgSemente||0,1)}/></CampoCard>}
                            <CampoCard label="Área (ha)"><EditCell catIdx={catIdx} prodIdx={prodIdx} field="area" value={fmtN(p.area,1)}/></CampoCard>
                            <CampoCard label="Qtd">{isSementes ? <EditCell catIdx={catIdx} prodIdx={prodIdx} field="qtd" value={fmtN(p.qtd||0,1)}/> : fmtQtdExata(qtd)}</CampoCard>
                            <CampoCard label="Unid.">
                              <select value={p.unidade||(isSementes?"bag":"kg")} onChange={e=>updateField(catIdx,prodIdx,"unidade",e.target.value)}
                                style={{padding:"3px 5px",border:"1px solid var(--t-bd-dddddd, #ddd)",borderRadius:4,fontSize:13,width:"100%",maxWidth:"100%"}}>
                                <option value="kg">kg</option>
                                <option value="Lt">Lt</option>
                                <option value="Tn">Tn</option>
                                <option value="bag">bag</option>
                                <option value="sc">sc</option>
                              </select>
                            </CampoCard>
                            <CampoCard label="Fase" wide><EditCell catIdx={catIdx} prodIdx={prodIdx} field="fase" type="text" value={p.fase}/></CampoCard>
                            <CampoCard label="Observação" wide><ObsCell catIdx={catIdx} prodIdx={prodIdx} value={p.obs} align="left" boxed/></CampoCard>
                            <CampoCard label="Ref. (R$)"><span style={{textDecoration:comprado?"line-through":"",color:"var(--t-fg-888888, #888)",display:"block"}}><EditCell catIdx={catIdx} prodIdx={prodIdx} field="preco_unit" value={fmt(p.preco_unit)}/></span></CampoCard>
                            <CampoCard label="Compra (R$)"><span style={{fontWeight:comprado?700:400,color:comprado?"var(--t-fg-2e7d32, #2e7d32)":"var(--t-fg-bbbbbb, #bbb)",display:"block"}}><EditCell catIdx={catIdx} prodIdx={prodIdx} field="preco_compra" value={comprado?fmt(p.preco_compra):""}/></span></CampoCard>
                            <CampoCard label="Revenda"><EditCell catIdx={catIdx} prodIdx={prodIdx} field="revenda" type="text" value={p.revenda}/></CampoCard>
                            <CampoCard label="Venc."><EditCell catIdx={catIdx} prodIdx={prodIdx} field="vencimento" type="text" value={p.vencimento}/></CampoCard>
                          </div>
                          <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",gap:10,padding:"8px 12px",background:"var(--t-bg-fafafa, #fafafa)",borderTop:"1px solid var(--t-bd-eeeeee, #eee)"}}>
                            <button onClick={()=>{if(window.confirm(`Remover "${p.produto}"?`))deleteProduct(catIdx,prodIdx);}}
                              style={{background:"none",border:"none",cursor:"pointer",color:"#e57373",fontSize:12,padding:0}}>🗑 Remover produto</button>
                            {MenuMoverProduto({ catIdx, prodIdx, produtos: cat.products })}
                            <button onClick={()=>toggleProd(chaveProd)}
                              style={{background:"none",border:"none",cursor:"pointer",color:"var(--t-fg-888888, #888)",fontSize:12,padding:0}}>Fechar ▴</button>
                          </div>
                          </>)}
                        </div>
                      );
                    })}
                    {addingTo?.catIdx===catIdx?(
                      <div style={{border:"1px solid "+colors.badge,borderRadius:9,background:"var(--t-bg-fffde7, #fffde7)",padding:"10px"}}>
                        <div style={{display:"grid",gridTemplateColumns:"repeat(2,minmax(0,1fr))",gap:10}}>
                          {addRowFields.filter(Boolean).map(field=>(
                            <CampoCard key={field} label={PROG_CAMPO_LABEL[field]||field} wide={["produto","ingrediente_ativo","obs","fase","revenda"].includes(field)}>
                              <input type={["dose","kgHa","area","preco_unit"].includes(field)?"number":"text"} step="any"
                                value={newProd[field]||""} onChange={e=>setNewProd(pv=>({...pv,[field]:e.target.value}))}
                                style={{width:"100%",padding:"6px 8px",fontSize:13,border:"1px solid var(--t-bd-cccccc, #ccc)",borderRadius:4}}/>
                            </CampoCard>
                          ))}
                        </div>
                        <div style={{display:"flex",gap:8,marginTop:12}}>
                          <button onClick={()=>addProduct(catIdx)} style={{flex:1,background:colors.bg,color:"#fff",border:"none",borderRadius:6,padding:"9px",cursor:"pointer",fontSize:13,fontWeight:700}}>✓ Adicionar</button>
                          <button onClick={()=>setAddingTo(null)} style={{background:"var(--t-bg-eeeeee, #eee)",border:"none",borderRadius:6,padding:"9px 16px",cursor:"pointer",fontSize:13}}>Cancelar</button>
                        </div>
                      </div>
                    ):(
                      <button onClick={()=>{setAddingTo({catIdx});setNewProd({produto:"",dose:"",kgHa:"",area:culture.area,fase:"",obs:"",preco_unit:"",ingrediente_ativo:"",revenda:"",vencimento:""});}}
                        style={{background:"none",border:"1px dashed "+colors.badge,color:colors.accent,borderRadius:6,padding:"9px",cursor:"pointer",fontSize:13,width:"100%"}}>+ Adicionar produto</button>
                    )}
                  </div>
                )}
                {isOpen&&(!isMobile||progMobileView==="tabela")&&(
                  <div style={{overflowX:"auto"}} ref={el=>{progScrollRefs.current[catIdx]=el;}} onScroll={e=>syncProgScroll(catIdx,e.target.scrollLeft)}>
                    <table style={{borderCollapse:"collapse",fontSize:fonteTabela,tableLayout:"fixed",width:tabelaMobile?PROG_MAX_TABLE_WIDTH_MOBILE:"100%",minWidth:tabelaMobile?PROG_MAX_TABLE_WIDTH_MOBILE:640}}>
                      <thead>
                        <tr style={{background:colors.light}}>
                          {progHeaders.map(h=>(
                            <th key={h} style={{padding:padCel,width:colW(h),textAlign:"center",color:colors.accent,fontSize:9,letterSpacing:1,textTransform:"uppercase",whiteSpace:semQuebra,borderBottom:"1px solid "+colors.badge+"44",...(h==="Produto"?stickyCol(colors.light):null)}}>{h}</th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {(cat.products||[]).map((p,prodIdx)=>{
                          const preco = precoEfetivo(p);
                          const qtd = isTS ? calcQtdTS(p,culture) : isSementes ? (p.qtd||0) : (p.dose>0?p.dose*p.area:p.area);
                          const total = qtd*preco;
                          const bg = prodIdx%2===0?"var(--t-bg-ffffff, #fff)":"var(--t-bg-fafafa, #fafafa)";
                          const comprado = p.preco_compra>0;
                          return (
                            <tr key={prodIdx} data-prod={catIdx+"|"+prodIdx} style={{background:bg}}>
                              <td style={{padding:padCel,width:colW("Produto"),textAlign:"center",fontWeight:600,overflowWrap:"break-word",...stickyCol(bg)}}><EditCell catIdx={catIdx} prodIdx={prodIdx} field="produto" type="text" value={p.produto}/></td>
                              {showIA && <td style={{padding:padCel,width:colW("I.A."),textAlign:"center",color:"var(--t-fg-666666, #666)",fontSize:10}}><EditCell catIdx={catIdx} prodIdx={prodIdx} field="ingrediente_ativo" type="text" value={p.ingrediente_ativo} truncate/></td>}
                              {!isSementes && <td style={{padding:padCel,width:colW("Dose"),textAlign:"center",whiteSpace:semQuebra}}><EditCell catIdx={catIdx} prodIdx={prodIdx} field="dose" value={fmtN(p.dose,3)}/></td>}
                              {isTS && <td style={{padding:padCel,width:colW("Kg semente/ha"),textAlign:"center",whiteSpace:semQuebra}}><EditCell catIdx={catIdx} prodIdx={prodIdx} field="kgHa" value={fmtN(p.kgHa||culture.kgSemente||0,1)}/></td>}
                              <td style={{padding:padCel,width:colW("Área(ha)"),textAlign:"center",whiteSpace:semQuebra}}><EditCell catIdx={catIdx} prodIdx={prodIdx} field="area" value={fmtN(p.area,1)}/></td>
                              <td style={{padding:padCel,width:colW("Qtd"),textAlign:"center",color:"var(--t-fg-555555, #555)",whiteSpace:semQuebra}}>
                                {isSementes ? <EditCell catIdx={catIdx} prodIdx={prodIdx} field="qtd" value={fmtN(p.qtd||0,1)}/> : fmtQtdExata(qtd)}
                              </td>
                              <td style={{padding:padCel,width:colW("Unid."),textAlign:"center",whiteSpace:semQuebra}}>
                                <select value={p.unidade||(isSementes?"bag":"kg")} onChange={e=>updateField(catIdx,prodIdx,"unidade",e.target.value)}
                                  style={{padding:"2px 4px",border:"1px solid var(--t-bd-dddddd, #ddd)",borderRadius:3,fontSize:11}}>
                                  <option value="kg">kg</option>
                                  <option value="Lt">Lt</option>
                                  <option value="Tn">Tn</option>
                                  <option value="bag">bag</option>
                                  <option value="sc">sc</option>
                                </select>
                              </td>
                              <td style={{padding:padCel,width:colW("Fase"),textAlign:"center",color:"var(--t-fg-777777, #777)",whiteSpace:semQuebra}}><EditCell catIdx={catIdx} prodIdx={prodIdx} field="fase" type="text" value={p.fase}/></td>
                              <td style={{padding:"3px 4px",width:colW("Obs"),textAlign:"center",color:"var(--t-fg-888888, #888)",overflowWrap:"break-word",verticalAlign:"middle"}}><ObsCell catIdx={catIdx} prodIdx={prodIdx} value={p.obs}/></td>
                              <td style={{padding:padCel,width:colW("Ref.(R$)"),textAlign:"center",color:"var(--t-fg-888888, #888)",textDecoration:comprado?"line-through":"",whiteSpace:semQuebra}}><EditCell catIdx={catIdx} prodIdx={prodIdx} field="preco_unit" value={fmt(p.preco_unit)}/></td>
                              <td style={{padding:padCel,width:colW("Compra(R$)"),textAlign:"center",fontWeight:comprado?700:400,color:comprado?"var(--t-fg-2e7d32, #2e7d32)":"var(--t-fg-bbbbbb, #bbb)",whiteSpace:semQuebra}}><EditCell catIdx={catIdx} prodIdx={prodIdx} field="preco_compra" value={comprado?fmt(p.preco_compra):""}/></td>
                              <td style={{padding:padCel,width:colW("Total"),textAlign:"center",fontWeight:700,color:comprado?"var(--t-fg-2e7d32, #2e7d32)":colors.bgTxt,whiteSpace:semQuebra}}>{fmt(total)}</td>
                              <td style={{padding:padCel,width:colW("R$/ha"),textAlign:"center",color:"var(--t-fg-666666, #666)",whiteSpace:semQuebra}}>{(()=>{ const areaRef = isSementes ? (p.area||0) : culture.area; return areaRef>0?fmt(total/areaRef):"-"; })()}</td>
                              <td style={{padding:padCel,width:colW("Revenda"),textAlign:"center",overflowWrap:"break-word"}}><EditCell catIdx={catIdx} prodIdx={prodIdx} field="revenda" type="text" value={p.revenda}/></td>
                              <td style={{padding:padCel,width:colW("Venc."),textAlign:"center",color:"var(--t-fg-888888, #888)",fontSize:10,whiteSpace:semQuebra}}><EditCell catIdx={catIdx} prodIdx={prodIdx} field="vencimento" type="text" value={p.vencimento}/></td>
                              <td style={{padding:"6px 4px",width:colW(""),textAlign:"center"}}>
                                {/* tabIndex -1: o Tab anda pelos campos da linha, nunca parando num botão que apaga o produto. */}
                                <div style={{display:"flex",gap:2,alignItems:"center",justifyContent:"center"}}>
                                  {MenuMoverProduto({ catIdx, prodIdx, produtos: cat.products, compacto: true })}
                                  <button tabIndex={-1} onClick={()=>{if(window.confirm(`Remover "${p.produto}"?`))deleteProduct(catIdx,prodIdx);}} style={{background:"none",border:"none",cursor:"pointer",color:"#e57373",fontSize:14}}>✕</button>
                                </div>
                              </td>
                            </tr>
                          );
                        })}
                        {addingTo?.catIdx===catIdx?(
                          <tr style={{background:"var(--t-bg-fffde7, #fffde7)"}}>
                            {addRowFields.map((field,i)=>(
                              <td key={i} style={{padding:"5px 6px"}}>
                                {field?(<input placeholder={field} type={["dose","kgHa","area","preco_unit"].includes(field)?"number":"text"} step="any"
                                  value={newProd[field]||""} onChange={e=>setNewProd(p=>({...p,[field]:e.target.value}))}
                                  style={{width:"100%",padding:"3px 5px",fontSize:11,border:"1px solid var(--t-bd-cccccc, #ccc)",borderRadius:3}}/>)
                                :<span style={{color:"var(--t-fg-bbbbbb, #bbb)",fontSize:10}}>-</span>}
                              </td>
                            ))}
                            <td style={{padding:"5px 6px"}}>
                              <button onClick={()=>addProduct(catIdx)} style={{background:colors.bg,color:"#fff",border:"none",borderRadius:4,padding:"3px 8px",cursor:"pointer",fontSize:12,marginRight:3}}>✓</button>
                              <button onClick={()=>setAddingTo(null)} style={{background:"var(--t-bg-eeeeee, #eee)",border:"none",borderRadius:4,padding:"3px 6px",cursor:"pointer",fontSize:12}}>✕</button>
                            </td>
                          </tr>
                        ):(
                          <tr><td colSpan={progHeaders.length} style={{padding:"5px 10px"}}>
                            <button onClick={()=>{setAddingTo({catIdx});setNewProd({produto:"",dose:"",kgHa:"",area:culture.area,fase:"",obs:"",preco_unit:"",ingrediente_ativo:"",revenda:"",vencimento:""});}}
                              style={{background:"none",border:"1px dashed "+colors.badge,color:colors.accent,borderRadius:5,padding:"3px 12px",cursor:"pointer",fontSize:11}}>+ Adicionar produto</button>
                          </td></tr>
                        )}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            );
          })}

          {/* Op costs */}
          <div style={{background:"var(--t-bg-ffffff, #fff)",borderRadius:10,overflow:"hidden",boxShadow:"0 1px 4px rgba(0,0,0,0.07)",marginTop:12}}>
            <div style={{background:"#37474f",color:"#fff",padding:"10px 16px",fontWeight:700,fontSize:13}}>🚜 Custos Operacionais (R$/ha)</div>
            <div style={{display:"flex",flexWrap:"wrap",gap:10,padding:14}}>
              {Object.entries(culture.op_costs||{}).map(([key,val])=>(
                <div key={key} style={{background:"var(--t-bg-f5f5f5, #f5f5f5)",borderRadius:7,padding:"9px 14px",minWidth:140}}>
                  <div style={{fontSize:10,color:"var(--t-fg-888888, #888)",marginBottom:3}}>{key}</div>
                  {editingOp===key
                    ?<input autoFocus type="number" defaultValue={val} step="10"
                        style={{fontSize:16,fontWeight:700,color:"var(--t-fg-37474f, #37474f)",border:"2px solid #546e7a",borderRadius:4,width:90,padding:"2px 5px"}}
                        onBlur={e=>{updateOpCost(key,e.target.value);setEditingOp(null);}}
                        onKeyDown={e=>{if(e.key==="Enter")e.target.blur();}}/>
                    :<div style={{fontSize:16,fontWeight:700,color:"var(--t-fg-37474f, #37474f)",cursor:"pointer"}} onClick={()=>setEditingOp(key)}>{fmt(val)} <span style={{fontSize:10,color:"var(--t-fg-bbbbbb, #bbb)"}}>✏</span></div>
                  }
                </div>
              ))}
              <div style={{background:"#37474f",color:"#fff",borderRadius:7,padding:"9px 14px",minWidth:140}}>
                <div style={{fontSize:10,opacity:0.7,marginBottom:3}}>OPERACIONAL TOTAL</div>
                <div style={{fontSize:16,fontWeight:700}}>{fmt(opTotal)}</div>
              </div>
              <div style={{background:colors.bg,color:"#fff",borderRadius:7,padding:"9px 14px",minWidth:160}}>
                <div style={{fontSize:10,opacity:0.7,marginBottom:3}}>CUSTO TOTAL/ha</div>
                <div style={{fontSize:18,fontWeight:700}}>{fmt(totalHa)}</div>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ══════════════════════════════════════════════════════
          RESUMO
      ══════════════════════════════════════════════════════ */}
      {(appView==="resumo_verao"||appView==="resumo_inv") && (()=>{
        const summary = appView==="resumo_verao" ? summaryVerao : summaryInverno;
        const cColors = appView==="resumo_verao" ? CULTURE_COLORS_VERAO : CULTURE_COLORS_INVERNO;
        const cotAdub = appView==="resumo_verao" ? cotVeraoAdub : cotInvAdub;
        const cotIns  = appView==="resumo_verao" ? cotVeraoIns  : cotInvIns;
        const prodAdub = appView==="resumo_verao" ? prodVeraoAdub : prodInvAdub;
        const prodIns  = appView==="resumo_verao" ? prodVeraoIns  : prodInvIns;

        // Melhor preço por produto de cada cotação
        function melhorPreco(produtos, cotacoes) {
          const map = {};
          produtos.forEach(p => {
            const key = p.nome.toLowerCase();
            const vals = Object.values(cotacoes).map(pr=>pr[key]).filter(v=>v>0);
            map[key] = vals.length ? Math.min(...vals) : null;
          });
          return map;
        }
        const melhAdub = melhorPreco(prodAdub, cotAdub);
        const melhIns  = melhorPreco(prodIns, cotIns);

        const totalRef = summary.filter(c=>c.ativo).reduce((s,c)=>s+c.insumos,0);
        const totalArea = summary.filter(c=>c.ativo).reduce((s,c)=>s+c.area,0);
        const totalAreaProg = summary.filter(c=>c.ativo).reduce((s,c)=>s+c.areaProg,0);

        return (
          <div style={{padding:"16px"}}>
            <div style={{display:"grid",gridTemplateColumns:"repeat(3,1fr)",gap:12,marginBottom:20}}>
              <div style={{background:"var(--t-bg-ffffff, #fff)",borderRadius:10,padding:"16px",boxShadow:"0 1px 4px rgba(0,0,0,0.08)"}}>
                <div style={{fontSize:11,color:"var(--t-fg-888888, #888)"}}>Área Total</div>
                <div style={{fontSize:22,fontWeight:800,color:"var(--t-fg-1a3a1a, #1a3a1a)"}}>{fmtN(totalArea)} ha</div>
              </div>
              <div style={{background:"var(--t-bg-ffffff, #fff)",borderRadius:10,padding:"16px",boxShadow:"0 1px 4px rgba(0,0,0,0.08)"}}>
                <div style={{fontSize:11,color:"var(--t-fg-888888, #888)"}}>Total Insumos (ref.)</div>
                <div style={{fontSize:22,fontWeight:800,color:"var(--t-fg-1a3a1a, #1a3a1a)"}}>{fmt(totalRef)}</div>
              </div>
              <div style={{background:"var(--t-bg-ffffff, #fff)",borderRadius:10,padding:"16px",boxShadow:"0 1px 4px rgba(0,0,0,0.08)"}}>
                <div style={{fontSize:11,color:"var(--t-fg-888888, #888)"}}>Média/ha</div>
                <div style={{fontSize:22,fontWeight:800,color:"var(--t-fg-1a3a1a, #1a3a1a)"}}>{totalAreaProg>0?fmt(totalRef/totalAreaProg):"-"}</div>
              </div>
            </div>
            {summary.filter(c=>c.ativo && c.area>0).map(c=>(
              <div key={c.name} style={{background:"var(--t-bg-ffffff, #fff)",borderRadius:12,overflow:"hidden",boxShadow:"0 2px 8px rgba(0,0,0,0.08)",marginBottom:14}}>
                <div style={{background:cColors[c.name]?.bg||"#333",color:"#fff",padding:"12px 18px",display:"flex",justifyContent:"space-between",alignItems:"center"}}>
                  <div style={{fontWeight:800,fontSize:16}}>{c.name} — {fmtN(c.area)} ha</div>
                  <div style={{fontSize:13,fontWeight:700}}>Total/ha: {fmt(c.total)}</div>
                </div>
                <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fit,minmax(140px,1fr))",gap:10,padding:14}}>
                  {c.cats.map(cat=>(
                    <div key={cat.name} style={{background:"var(--t-bg-f8f9fa, #f8f9fa)",borderRadius:8,padding:"9px 12px"}}>
                      <div style={{fontSize:10,color:"var(--t-fg-888888, #888)",marginBottom:3}}>{cat.name}</div>
                      <div style={{fontSize:14,fontWeight:700,color:cColors[c.name]?.bg||"var(--t-fg-333333, #333)"}}>{fmt(cat.total)}</div>
                      <div style={{fontSize:10,color:"var(--t-fg-aaaaaa, #aaa)"}}>{c.areaProg>0?fmt(cat.total/c.areaProg):"-"}/ha</div>
                    </div>
                  ))}
                </div>
              </div>
            ))}
          </div>
        );
      })()}

      {/* ══════════════════════════════════════════════════════
          PLANEJAMENTO DE CAMPO
      ══════════════════════════════════════════════════════ */}
      {appView==="plan_verao" && <PlanejamentoTable data={planVerao} setData={setPlanVerao} tipo="verao" cultureColors={CULTURE_COLORS_VERAO} onGerarCotacao={gerarCotacaoSementesDoPlano} onGerarCotacaoAdub={gerarCotacaoAdubacaoDoPlano} onEnviarMedias={enviarMediasParaProgramacao} obs={planObsVerao} setObs={setPlanObsVerao} obs2={planObsVerao2} setObs2={setPlanObsVerao2}/>}
      {appView==="plan_inv" && <PlanejamentoTable data={planSafrinha} setData={setPlanSafrinha} tipo="inv" cultureColors={CULTURE_COLORS_INVERNO} onGerarCotacao={gerarCotacaoSementesDoPlano} onGerarCotacaoAdub={gerarCotacaoAdubacaoDoPlano} onEnviarMedias={enviarMediasParaProgramacao} obs={planObsSafrinha} setObs={setPlanObsSafrinha} obs2={planObsSafrinha2} setObs2={setPlanObsSafrinha2}/>}
      {appView==="ts_verao" && <TSKitSulcoView data={tsVerao} setData={setTsVerao} titulo="TS / Kit Sulco — Safra Verão" cor="#1a5c2e" cultureColors={CULTURE_COLORS_VERAO} dProg={dataVerao}
        onRefazer={apagarManuais=>{ salvarSnapshot("Refazer TS / Kit Sulco Verão da Programação", { ts_verao: tsVerao });
                         setTsVerao(rs => refazerGruposTS(rs, computarGruposTS(dataVerao, planVerao), apagarManuais)); }}/>}
      {appView==="ts_inv" && <TSKitSulcoView data={tsSafrinha} setData={setTsSafrinha} titulo="TS / Kit Sulco — Safrinha/Inverno" cor="#5c4a00" cultureColors={CULTURE_COLORS_INVERNO} dProg={dataInverno}
        onRefazer={apagarManuais=>{ salvarSnapshot("Refazer TS / Kit Sulco Inverno da Programação", { ts_safrinha: tsSafrinha });
                         setTsSafrinha(rs => refazerGruposTS(rs, computarGruposTS(dataInverno, planSafrinha), apagarManuais)); }}/>}

      {/* ══════════════════════════════════════════════════════
          COLHEITA / PRODUTIVIDADE
      ══════════════════════════════════════════════════════ */}
      {appView==="colheita" && (()=>{
        const recsTab = colheitaRecords.filter(r=>r.tipo===colheitaTipoTab);
        const jaTem = new Set(recsTab.filter(r=>r.safra===safraAtiva).map(r=>r.loteId));
        const planData = colheitaTipoTab==="verao" ? planVerao : planSafrinha;
        const faltantes = planData.filter(l=>l.lote && l.lote.trim() && !jaTem.has(l.id));
        const corTab = colheitaTipoTab==="verao" ? "#1a5c2e" : "#5c4a00";
        return (
        <div style={{padding:"16px"}}>
          <div style={{display:"flex",gap:6,marginBottom:14}}>
            {[["verao","🌱 Verão"],["inv","🌾 Inverno"]].map(([t,l])=>(
              <button key={t} onClick={()=>setColheitaTipoTab(t)}
                style={{padding:"7px 16px",background:colheitaTipoTab===t?corTab:"var(--t-bg-ffffff, #fff)",border:`1px solid ${colheitaTipoTab===t?corTab:"var(--t-bd-dddddd, #ddd)"}`,borderRadius:20,color:colheitaTipoTab===t?"#fff":"var(--t-fg-555555, #555)",fontSize:12,cursor:"pointer",fontWeight:colheitaTipoTab===t?700:400}}>{l}</button>
            ))}
          </div>
          <div style={{background:"var(--t-bg-ffffff, #fff)",borderRadius:10,padding:"14px 18px",marginBottom:14,boxShadow:"0 1px 4px rgba(0,0,0,0.08)",display:"flex",alignItems:"center",gap:16,flexWrap:"wrap"}}>
            <div>
              <div style={{fontSize:11,color:"var(--t-fg-888888, #888)",textTransform:"uppercase",letterSpacing:1}}>Área colhida</div>
              <div style={{fontSize:20,fontWeight:800,color:"var(--t-fg-2e7d32, #2e7d32)"}}>{fmtN(colheitaTotais.totalArea,1)} ha</div>
            </div>
            <div style={{borderLeft:"1px solid var(--t-bd-eeeeee, #eee)",paddingLeft:16}}>
              <div style={{fontSize:11,color:"var(--t-fg-888888, #888)"}}>Total colhido</div>
              <div style={{fontSize:18,fontWeight:700,color:"var(--t-fg-2e7d32, #2e7d32)"}}>{fmtN(colheitaTotais.totalSacas,1)} sc</div>
            </div>
            <div style={{borderLeft:"1px solid var(--t-bd-eeeeee, #eee)",paddingLeft:16}}>
              <div style={{fontSize:11,color:"var(--t-fg-888888, #888)"}}>Produtividade média</div>
              <div style={{fontSize:18,fontWeight:700,color:"var(--t-fg-2e7d32, #2e7d32)"}}>{fmtN(colheitaTotais.media,1)} sc/ha</div>
            </div>
            <div style={{marginLeft:"auto",display:"flex",gap:8,alignItems:"center"}}>
              <ImportButton label="Importar planilha" color="#2e7d32" onFile={handleImportColheita}/>
              <button onClick={()=>{setNewColheita(p=>({...p,tipo:colheitaTipoTab,loteId:""}));setAddingColheita(a=>!a);}} style={{padding:"6px 14px",background:"none",border:"1px dashed #2e7d32",color:"var(--t-fg-2e7d32, #2e7d32)",borderRadius:6,fontSize:11,cursor:"pointer"}}>+ Registro</button>
            </div>
          </div>
          {faltantes.length>0 && (
            <div style={{background:"var(--t-bg-e3f2fd, #e3f2fd)",border:"1px solid var(--t-bd-90caf9, #90caf9)",borderRadius:8,padding:"10px 14px",marginBottom:10,fontSize:12,color:"var(--t-fg-1565c0, #1565C0)",display:"flex",alignItems:"center",gap:10,flexWrap:"wrap"}}>
              📋 {faltantes.length} lote(s) do Planejamento {colheitaTipoTab==="verao"?"Verão":"Inverno"} desta safra ainda sem registro de colheita.
              <button onClick={importarTodosLotesPlanejamento} style={{padding:"6px 14px",background:"#1565C0",border:"none",borderRadius:6,color:"#fff",fontSize:11,fontWeight:700,cursor:"pointer"}}>📥 Importar todos os lotes</button>
            </div>
          )}
          {importMsg?.modulo==="colheita" && <div style={{background:"var(--t-bg-fffde7, #fffde7)",border:"1px solid #fbc02d",borderRadius:8,padding:"8px 14px",marginBottom:10,fontSize:12,color:"var(--t-fg-7a5c00, #7a5c00)"}}>{importMsg.texto}</div>}
          <div style={{fontSize:11,color:"var(--t-fg-999999, #999)",marginBottom:8}}>O lote é resolvido pelo nome cadastrado no Planejamento de Campo (Verão/Inverno), de onde vêm cultura, área e previsão de colheita. Colunas reconhecidas na importação: lote, cultura (opcional, sobrepõe o plano), data, área_ha (opcional), sacas (ou kg), umidade, pmg, obs.</div>

          <div style={{background:"var(--t-bg-ffffff, #fff)",borderRadius:10,overflow:"hidden",boxShadow:"0 1px 4px rgba(0,0,0,0.07)"}}>
            <div style={{overflowX:"auto"}}>
            <table style={{width:"100%",borderCollapse:"collapse",fontSize:12}}>
              <thead>
                <tr style={{background:"var(--t-bg-e8f5e9, #e8f5e9)"}}>
                  {["Lote","Cultura","Variedade","População","Data Plantio","Data","Área(ha)","Sacas","Sc/ha","PMG(g)","Umid.(%)","Prev. Colheita","Obs",""].map(h=>(
                    <th key={h} style={{padding:"7px 9px",textAlign:["Lote","Cultura","Variedade","Obs"].includes(h)?"left":"right",color:"var(--t-fg-2e7d32, #2e7d32)",fontSize:10,letterSpacing:1,textTransform:"uppercase",borderBottom:"1px solid var(--t-bd-a5d6a7, #a5d6a7)",whiteSpace:"nowrap"}}>{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {recsTab.map((r,i)=>{
                  const prod = r.areaHa>0 ? r.sacas/r.areaHa : 0;
                  const bg = i%2===0?"var(--t-bg-ffffff, #fff)":"var(--t-bg-fafafa, #fafafa)";
                  return (
                    <tr key={r.id} style={{background:bg}}>
                      <td style={{padding:"6px 9px",fontWeight:600}}><RecEditCell recKey={"col|"+r.id} field="lote" value={r.lote} onCommit={v=>updateRecordField(setColheitaRecords,r.id,"lote",v)}/></td>
                      <td style={{padding:"6px 9px"}}><RecEditCell recKey={"col|"+r.id} field="cultura" value={r.cultura} onCommit={v=>updateRecordField(setColheitaRecords,r.id,"cultura",v)}/></td>
                      <td style={{padding:"6px 9px",color:"var(--t-fg-555555, #555)"}}>{r.variedade||"—"}</td>
                      <td style={{padding:"6px 9px",textAlign:"right",color:"var(--t-fg-888888, #888)",fontSize:11}}>{r.populacao||"—"}</td>
                      <td style={{padding:"6px 9px",textAlign:"right",color:"var(--t-fg-888888, #888)",fontSize:11}}>{r.dataPlantio||"—"}</td>
                      <td style={{padding:"6px 9px",textAlign:"right"}}><RecEditCell recKey={"col|"+r.id} field="data" align="right" value={r.data} onCommit={v=>updateRecordField(setColheitaRecords,r.id,"data",v)}/></td>
                      <td style={{padding:"6px 9px",textAlign:"right"}}><RecEditCell recKey={"col|"+r.id} field="areaHa" type="number" align="right" value={fmtN(r.areaHa,1)} onCommit={v=>updateRecordField(setColheitaRecords,r.id,"areaHa",v,true)}/></td>
                      <td style={{padding:"6px 9px",textAlign:"right"}}><RecEditCell recKey={"col|"+r.id} field="sacas" type="number" align="right" value={fmtN(r.sacas,1)} onCommit={v=>updateRecordField(setColheitaRecords,r.id,"sacas",v,true)}/></td>
                      <td style={{padding:"6px 9px",textAlign:"right",fontWeight:700,color:"var(--t-fg-2e7d32, #2e7d32)"}}>{fmtN(prod,1)}</td>
                      <td style={{padding:"6px 9px",textAlign:"right"}}><RecEditCell recKey={"col|"+r.id} field="pmg" type="number" align="right" value={fmtN(r.pmg||0,1)} onCommit={v=>updateRecordField(setColheitaRecords,r.id,"pmg",v,true)}/></td>
                      <td style={{padding:"6px 9px",textAlign:"right"}}><RecEditCell recKey={"col|"+r.id} field="umidade" type="number" align="right" value={fmtN(r.umidade,1)} onCommit={v=>updateRecordField(setColheitaRecords,r.id,"umidade",v,true)}/></td>
                      <td style={{padding:"6px 9px",textAlign:"right",color:"var(--t-fg-888888, #888)",fontSize:11}}>{r.previsaoColheita||"—"}</td>
                      <td style={{padding:"6px 9px",color:"var(--t-fg-888888, #888)"}}><RecEditCell recKey={"col|"+r.id} field="obs" value={r.obs} onCommit={v=>updateRecordField(setColheitaRecords,r.id,"obs",v)}/></td>
                      <td style={{padding:"6px 4px",textAlign:"center"}}>
                        <button onClick={()=>{if(window.confirm("Remover registro?"))deleteRecord(setColheitaRecords,r.id);}} style={{background:"none",border:"none",cursor:"pointer",color:"#e57373",fontSize:14}}>✕</button>
                      </td>
                    </tr>
                  );
                })}
                {addingColheita && (
                  <tr style={{background:"var(--t-bg-fffde7, #fffde7)"}}>
                    <td style={{padding:"5px 6px"}} colSpan={2}>
                      <select value={newColheita.loteId} onChange={e=>{
                          const lote = lotesDisponiveis.find(l=>l.id===e.target.value);
                          setNewColheita(p=>({...p,loteId:e.target.value,areaHa:lote?lote.area:""}));
                        }} style={{width:"100%",padding:"3px 5px",fontSize:11,border:"1px solid var(--t-bd-cccccc, #ccc)",borderRadius:3}}>
                        <option value="">Selecione o lote...</option>
                        {lotesDisponiveis.map(l=><option key={l.id} value={l.id}>{l.lote} — {l.cultura}</option>)}
                      </select>
                    </td>
                    {(()=>{ const loteSel = lotesDisponiveis.find(l=>l.id===newColheita.loteId); return (<>
                      <td style={{padding:"5px 6px",fontSize:11,color:"var(--t-fg-888888, #888)"}}>{loteSel?.variedade||"—"}</td>
                      <td style={{padding:"5px 6px",textAlign:"right",fontSize:11,color:"var(--t-fg-888888, #888)"}}>{loteSel?.populacao||"—"}</td>
                      <td style={{padding:"5px 6px",textAlign:"right",fontSize:11,color:"var(--t-fg-888888, #888)"}}>{loteSel?.dataPlantio||"—"}</td>
                    </>); })()}
                    <td style={{padding:"5px 6px"}}><input placeholder="Data" value={newColheita.data} onChange={e=>setNewColheita(p=>({...p,data:e.target.value}))} style={{width:"100%",padding:"3px 5px",fontSize:11,border:"1px solid var(--t-bd-cccccc, #ccc)",borderRadius:3}}/></td>
                    <td style={{padding:"5px 6px"}}><input placeholder="Área" type="number" step="any" value={newColheita.areaHa} onChange={e=>setNewColheita(p=>({...p,areaHa:e.target.value}))} style={{width:"100%",padding:"3px 5px",fontSize:11,border:"1px solid var(--t-bd-cccccc, #ccc)",borderRadius:3}}/></td>
                    <td style={{padding:"5px 6px"}}><input placeholder="Sacas" type="number" step="any" value={newColheita.sacas} onChange={e=>setNewColheita(p=>({...p,sacas:e.target.value}))} style={{width:"100%",padding:"3px 5px",fontSize:11,border:"1px solid var(--t-bd-cccccc, #ccc)",borderRadius:3}}/></td>
                    <td/>
                    <td style={{padding:"5px 6px"}}><input placeholder="PMG(g)" type="number" step="any" value={newColheita.pmg} onChange={e=>setNewColheita(p=>({...p,pmg:e.target.value}))} style={{width:"100%",padding:"3px 5px",fontSize:11,border:"1px solid var(--t-bd-cccccc, #ccc)",borderRadius:3}}/></td>
                    <td style={{padding:"5px 6px"}}><input placeholder="Umid.%" type="number" step="any" value={newColheita.umidade} onChange={e=>setNewColheita(p=>({...p,umidade:e.target.value}))} style={{width:"100%",padding:"3px 5px",fontSize:11,border:"1px solid var(--t-bd-cccccc, #ccc)",borderRadius:3}}/></td>
                    <td/>
                    <td style={{padding:"5px 6px"}}><input placeholder="Obs" value={newColheita.obs} onChange={e=>setNewColheita(p=>({...p,obs:e.target.value}))} style={{width:"100%",padding:"3px 5px",fontSize:11,border:"1px solid var(--t-bd-cccccc, #ccc)",borderRadius:3}}/></td>
                    <td style={{padding:"5px 6px"}}>
                      <button onClick={submitColheita} style={{background:"#2e7d32",color:"#fff",border:"none",borderRadius:4,padding:"3px 8px",cursor:"pointer",fontSize:12,marginRight:3}}>✓</button>
                      <button onClick={()=>setAddingColheita(false)} style={{background:"var(--t-bg-eeeeee, #eee)",border:"none",borderRadius:4,padding:"3px 6px",cursor:"pointer",fontSize:12}}>✕</button>
                    </td>
                  </tr>
                )}
                {recsTab.length===0 && !addingColheita && (
                  <tr><td colSpan={14} style={{padding:"20px",textAlign:"center",color:"var(--t-fg-bbbbbb, #bbb)",fontSize:12}}>Nenhum registro de colheita {colheitaTipoTab==="verao"?"de Verão":"de Inverno"} ainda. Importe uma planilha ou adicione manualmente.</td></tr>
                )}
              </tbody>
            </table>
            </div>
          </div>
        </div>
        );
      })()}

      {/* ══════════════════════════════════════════════════════
          VENDAS DE GRÃOS
      ══════════════════════════════════════════════════════ */}
      {appView==="vendas" && (()=>{
        const CULTS = ["Soja","Milho","Feijão","Trigo","Sorgo"];
        const porCultura = vendasRecords.filter(v=>v.cultura===vendaCulturaTab);
        const filtradas = porCultura.filter(v=>vendaFiltroSafra==="Todas"||v.safra===vendaFiltroSafra);
        const safrasDaCultura = ["Todas",...[...new Set(porCultura.map(v=>v.safra).filter(Boolean))].sort()];
        const totalVendido = filtradas.reduce((s,v)=>s+(v.qtd||0)*(v.preco||0),0);
        const totalQtd = filtradas.reduce((s,v)=>s+(v.qtd||0),0);
        const cc = CULTURE_COLORS_VERAO[vendaCulturaTab] || CULTURE_COLORS_INVERNO[vendaCulturaTab] || {bg:"#1565C0"};
        return (
          <div style={{padding:"16px"}}>
            <div style={{display:"flex",gap:6,marginBottom:14,flexWrap:"wrap"}}>
              {CULTS.map(c=>(
                <button key={c} onClick={()=>{setVendaCulturaTab(c);setVendaFiltroSafra("Todas");}}
                  style={{padding:"7px 16px",background:vendaCulturaTab===c?cc.bg:"var(--t-bg-ffffff, #fff)",border:`1px solid ${vendaCulturaTab===c?cc.bg:"var(--t-bd-dddddd, #ddd)"}`,borderRadius:20,color:vendaCulturaTab===c?"#fff":"var(--t-fg-555555, #555)",fontSize:12,cursor:"pointer",fontWeight:vendaCulturaTab===c?700:400}}>{c}</button>
              ))}
            </div>

            <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fit,minmax(160px,1fr))",gap:12,marginBottom:14}}>
              <div style={{background:"var(--t-bg-ffffff, #fff)",borderRadius:10,padding:14,boxShadow:"0 1px 4px rgba(0,0,0,0.08)"}}>
                <div style={{fontSize:11,color:"var(--t-fg-888888, #888)"}}>Total vendido ({vendaCulturaTab})</div>
                <div style={{fontSize:18,fontWeight:800,color:tc(cc.bg,"fg")}}>{fmt(totalVendido)}</div>
              </div>
              <div style={{background:"var(--t-bg-ffffff, #fff)",borderRadius:10,padding:14,boxShadow:"0 1px 4px rgba(0,0,0,0.08)"}}>
                <div style={{fontSize:11,color:"var(--t-fg-888888, #888)"}}>Total quantidade</div>
                <div style={{fontSize:18,fontWeight:800,color:tc(cc.bg,"fg")}}>{fmtN(totalQtd,1)}</div>
              </div>
              <div style={{background:"var(--t-bg-ffffff, #fff)",borderRadius:10,padding:14,boxShadow:"0 1px 4px rgba(0,0,0,0.08)"}}>
                <div style={{fontSize:11,color:"var(--t-fg-888888, #888)"}}>Preço médio</div>
                <div style={{fontSize:18,fontWeight:800,color:tc(cc.bg,"fg")}}>{totalQtd>0?fmt(totalVendido/totalQtd):"—"}</div>
              </div>
            </div>

            <div style={{display:"flex",gap:8,marginBottom:14,alignItems:"center",flexWrap:"wrap"}}>
              <select value={vendaFiltroSafra} onChange={e=>setVendaFiltroSafra(e.target.value)} style={{padding:"6px 10px",border:"1px solid var(--t-bd-dddddd, #ddd)",borderRadius:6,fontSize:12}}>
                {safrasDaCultura.map(s=><option key={s}>{s}</option>)}
              </select>
              <button onClick={()=>{setNewVenda(p=>({...p,cultura:vendaCulturaTab}));setVendaSubmitError("");setAddingVenda(a=>!a);}}
                style={{padding:"6px 14px",background:"none",border:`1px dashed ${cc.bg}`,color:tc(cc.bg,"fg"),borderRadius:6,fontSize:11,cursor:"pointer"}}>+ Nova Venda</button>
            </div>

            <div style={{background:"var(--t-bg-ffffff, #fff)",borderRadius:10,overflow:"hidden",boxShadow:"0 1px 4px rgba(0,0,0,0.07)"}}>
              <div style={{overflowX:"auto"}}>
              <table style={{width:"100%",borderCollapse:"collapse",fontSize:12}}>
                <thead>
                  <tr style={{background:tc(cc.light,"bg")||"var(--t-bg-e3f2fd, #e3f2fd)"}}>
                    {["Safra","Qtd","Unid.","R$/Unid.","Total","Comprador","Dt.Entrega","Dt.Pgto","Obs",""].map(h=>(
                      <th key={h} style={{padding:"7px 9px",textAlign:["Safra","Comprador","Dt.Entrega","Dt.Pgto","Obs"].includes(h)?"left":"right",color:tc(cc.accent,"fg")||tc(cc.bg,"fg"),fontSize:10,letterSpacing:1,textTransform:"uppercase",borderBottom:"1px solid #0002",whiteSpace:"nowrap"}}>{h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {filtradas.map((v,i)=>(
                    <tr key={v.id} style={{background:i%2===0?"var(--t-bg-ffffff, #fff)":"var(--t-bg-fafafa, #fafafa)"}}>
                      <td style={{padding:"6px 9px",color:"var(--t-fg-888888, #888)",fontSize:11}}><RecEditCell recKey={"venda|"+v.id} field="safra" value={v.safra} onCommit={val=>updateRecordField(setVendasRecords,v.id,"safra",val)}/></td>
                      <td style={{padding:"6px 9px",textAlign:"right"}}><RecEditCell recKey={"venda|"+v.id} field="qtd" type="number" align="right" value={fmtN(v.qtd,1)} onCommit={val=>updateRecordField(setVendasRecords,v.id,"qtd",val,true)}/></td>
                      <td style={{padding:"6px 9px",textAlign:"right",color:"var(--t-fg-888888, #888)"}}><RecEditCell recKey={"venda|"+v.id} field="unidade" value={v.unidade} onCommit={val=>updateRecordField(setVendasRecords,v.id,"unidade",val)}/></td>
                      <td style={{padding:"6px 9px",textAlign:"right"}}><RecEditCell recKey={"venda|"+v.id} field="preco" type="number" align="right" value={fmt(v.preco)} onCommit={val=>updateRecordField(setVendasRecords,v.id,"preco",val,true)}/></td>
                      <td style={{padding:"6px 9px",textAlign:"right",fontWeight:700,color:tc(cc.bg,"fg")}}>{fmt((v.qtd||0)*(v.preco||0))}</td>
                      <td style={{padding:"6px 9px",fontWeight:600}}><RecEditCell recKey={"venda|"+v.id} field="comprador" value={v.comprador} onCommit={val=>updateRecordField(setVendasRecords,v.id,"comprador",val)}/></td>
                      <td style={{padding:"6px 9px",color:"var(--t-fg-888888, #888)",fontSize:11}}><RecEditCell recKey={"venda|"+v.id} field="dataEntrega" value={v.dataEntrega} onCommit={val=>updateRecordField(setVendasRecords,v.id,"dataEntrega",val)}/></td>
                      <td style={{padding:"6px 9px",color:"var(--t-fg-888888, #888)",fontSize:11}}><RecEditCell recKey={"venda|"+v.id} field="dataPagamento" value={v.dataPagamento} onCommit={val=>updateRecordField(setVendasRecords,v.id,"dataPagamento",val)}/></td>
                      <td style={{padding:"6px 9px",color:"var(--t-fg-aaaaaa, #aaa)",fontSize:11}}><RecEditCell recKey={"venda|"+v.id} field="obs" value={v.obs} onCommit={val=>updateRecordField(setVendasRecords,v.id,"obs",val)}/></td>
                      <td style={{padding:"6px 4px",textAlign:"center",whiteSpace:"nowrap"}}>
                        <button onClick={()=>gerarICSVenda(v)} title="Adicionar lembrete de pagamento ao calendário" style={{background:"none",border:"none",cursor:"pointer",color:v.dataPagamento?tc(cc.bg,"fg"):"var(--t-fg-cccccc, #ccc)",fontSize:14,marginRight:6}}>📅</button>
                        <button onClick={()=>{if(window.confirm("Remover venda?"))deleteRecord(setVendasRecords,v.id);}} style={{background:"none",border:"none",cursor:"pointer",color:"#e57373",fontSize:14}}>✕</button>
                      </td>
                    </tr>
                  ))}
                  {addingVenda && (
                    <tr style={{background:"var(--t-bg-fffde7, #fffde7)"}}>
                      <td style={{padding:"5px 6px"}}><input placeholder={safraAtiva} value={newVenda.safra} onChange={e=>setNewVenda(p=>({...p,safra:e.target.value}))} style={{width:"100%",padding:"3px 5px",fontSize:11,border:"1px solid var(--t-bd-cccccc, #ccc)",borderRadius:3}}/></td>
                      <td style={{padding:"5px 6px"}}><input placeholder="Qtd." type="number" step="any" value={newVenda.qtd} onChange={e=>setNewVenda(p=>({...p,qtd:e.target.value}))} style={{width:"100%",padding:"3px 5px",fontSize:11,border:"1px solid var(--t-bd-cccccc, #ccc)",borderRadius:3,textAlign:"right"}}/></td>
                      <td style={{padding:"5px 6px"}}>
                        <select value={newVenda.unidade} onChange={e=>setNewVenda(p=>({...p,unidade:e.target.value}))} style={{width:"100%",padding:"3px 5px",fontSize:11,border:"1px solid var(--t-bd-cccccc, #ccc)",borderRadius:3}}>
                          <option value="sc">sc</option>
                          <option value="ton">ton</option>
                          <option value="kg">kg</option>
                        </select>
                      </td>
                      <td style={{padding:"5px 6px"}}><input placeholder="R$/Unid." type="number" step="any" value={newVenda.preco} onChange={e=>setNewVenda(p=>({...p,preco:e.target.value}))} style={{width:"100%",padding:"3px 5px",fontSize:11,border:"1px solid var(--t-bd-cccccc, #ccc)",borderRadius:3,textAlign:"right"}}/></td>
                      <td/>
                      <td style={{padding:"5px 6px"}}><input placeholder="Comprador" value={newVenda.comprador} onChange={e=>setNewVenda(p=>({...p,comprador:e.target.value}))} style={{width:"100%",padding:"3px 5px",fontSize:11,border:"1px solid var(--t-bd-cccccc, #ccc)",borderRadius:3}}/></td>
                      <td style={{padding:"5px 6px"}}><input placeholder="Dt. Entrega" value={newVenda.dataEntrega} onChange={e=>setNewVenda(p=>({...p,dataEntrega:e.target.value}))} style={{width:"100%",padding:"3px 5px",fontSize:11,border:"1px solid var(--t-bd-cccccc, #ccc)",borderRadius:3}}/></td>
                      <td style={{padding:"5px 6px"}}><input placeholder="Dt. Pagamento" value={newVenda.dataPagamento} onChange={e=>setNewVenda(p=>({...p,dataPagamento:e.target.value}))} style={{width:"100%",padding:"3px 5px",fontSize:11,border:"1px solid var(--t-bd-cccccc, #ccc)",borderRadius:3}}/></td>
                      <td style={{padding:"5px 6px"}}><input placeholder="Obs" value={newVenda.obs} onChange={e=>setNewVenda(p=>({...p,obs:e.target.value}))} style={{width:"100%",padding:"3px 5px",fontSize:11,border:"1px solid var(--t-bd-cccccc, #ccc)",borderRadius:3}}/></td>
                      <td style={{padding:"5px 6px"}}>
                        <button onClick={submitVenda} style={{background:cc.bg,color:"#fff",border:"none",borderRadius:4,padding:"3px 8px",cursor:"pointer",fontSize:12,marginRight:3}}>✓</button>
                        <button onClick={()=>{setAddingVenda(false);setVendaSubmitError("");}} style={{background:"var(--t-bg-eeeeee, #eee)",border:"none",borderRadius:4,padding:"3px 6px",cursor:"pointer",fontSize:12}}>✕</button>
                      </td>
                    </tr>
                  )}
                  {addingVenda && vendaSubmitError && (
                    <tr style={{background:"var(--t-bg-fffde7, #fffde7)"}}>
                      <td colSpan={10} style={{padding:"2px 9px 8px",color:"var(--t-fg-c62828, #c62828)",fontSize:11,fontWeight:600}}>⚠ {vendaSubmitError}</td>
                    </tr>
                  )}
                  {filtradas.length===0 && !addingVenda && (
                    <tr><td colSpan={10} style={{padding:"20px",textAlign:"center",color:"var(--t-fg-bbbbbb, #bbb)",fontSize:12}}>Nenhuma venda de {vendaCulturaTab} registrada ainda.</td></tr>
                  )}
                </tbody>
              </table>
              </div>
            </div>

            {/* Recebimentos mês a mês — todas as culturas, pela Dt. Pgto de cada venda */}
            {(()=>{
              const nv = x => typeof x === "number" ? x : parseNumBR(x);
              const hoje = new Date(); const inicioHoje = new Date(hoje.getFullYear(), hoje.getMonth(), hoje.getDate());
              const meses = {}; const semData = [];
              vendasRecords.forEach(v => {
                const val = nv(v.qtd) * nv(v.preco); if (!(val > 0)) return;
                const p = parseDataFlexivel(v.dataPagamento);
                if (!p) { semData.push(v); return; }
                const k = `${p.y}-${String(p.m).padStart(2,"0")}`;
                const m = meses[k] = meses[k] || { k, total:0, recebido:0, porCult:{} };
                m.total += val; m.porCult[v.cultura||"—"] = (m.porCult[v.cultura||"—"]||0) + val;
                if (new Date(p.y, p.m-1, p.d) < inicioHoje) m.recebido += val;
              });
              const lista = Object.values(meses).sort((a,b)=>a.k.localeCompare(b.k));
              if (!lista.length) return null;
              const cults = [...new Set(lista.flatMap(m=>Object.keys(m.porCult)))];
              let acum = 0;
              return (
                <div data-recebimentos-mensais="1" style={{background:"var(--t-bg-ffffff, #fff)",borderRadius:10,marginTop:14,boxShadow:"0 1px 4px rgba(0,0,0,0.07)",overflow:"hidden"}}>
                  <div style={{padding:"10px 14px",fontSize:13,fontWeight:800,color:"var(--t-fg-2e7d32, #2e7d32)",borderBottom:"1px solid var(--t-bd-eeeeee, #eee)"}}>💰 Recebimentos mês a mês <span style={{fontWeight:400,fontSize:11,color:"var(--t-fg-888888, #888)"}}>(todas as culturas, pela data de pagamento)</span></div>
                  <div style={{overflowX:"auto"}}>
                    <table style={{width:"100%",borderCollapse:"collapse",fontSize:12,fontVariantNumeric:"tabular-nums"}}>
                      <thead><tr style={{background:"var(--t-bg-f1f8e9, #f1f8e9)"}}>
                        {["Mês",...cults,"Total do mês","Acumulado"].map(h=><th key={h} style={{padding:"6px 10px",textAlign:h==="Mês"?"left":"right",fontSize:10,letterSpacing:1,textTransform:"uppercase",color:"var(--t-fg-2e7d32, #2e7d32)",whiteSpace:"nowrap"}}>{h}</th>)}
                      </tr></thead>
                      <tbody>
                        {lista.map((m,i)=>{ acum += m.total; const passou = m.recebido >= m.total - 0.005; return (
                          <tr key={m.k} style={{background:i%2?"var(--t-bg-fafafa, #fafafa)":"var(--t-bg-ffffff, #fff)",color:passou?"var(--t-fg-9e9e9e, #9e9e9e)":"inherit"}}>
                            <td style={{padding:"6px 10px",fontWeight:700,whiteSpace:"nowrap"}}>{rotuloVencimentoCompra(m.k)}{passou && <span style={{fontSize:10,marginLeft:6}}>✓ recebido</span>}</td>
                            {cults.map(c=><td key={c} style={{padding:"6px 10px",textAlign:"right",whiteSpace:"nowrap"}}>{m.porCult[c] ? fmt(m.porCult[c]) : ""}</td>)}
                            <td style={{padding:"6px 10px",textAlign:"right",fontWeight:800,color:passou?"var(--t-fg-9e9e9e, #9e9e9e)":"var(--t-fg-2e7d32, #2e7d32)",whiteSpace:"nowrap"}}>{fmt(m.total)}</td>
                            <td style={{padding:"6px 10px",textAlign:"right",whiteSpace:"nowrap"}}>{fmt(acum)}</td>
                          </tr>); })}
                      </tbody>
                    </table>
                  </div>
                  {semData.length>0 && <div style={{padding:"8px 14px",fontSize:11,color:"var(--t-fg-6d4c41, #6d4c41)",background:"var(--t-bg-fff8e1, #fff8e1)"}}>⚠ {semData.length} venda(s) sem data de pagamento que dê pra ler ficaram de fora: {semData.map(v=>`${v.cultura||""} ${v.comprador||""}`).join(" · ")}.</div>}
                </div>
              );
            })()}
          </div>
        );
      })()}

      {/* ══════════════════════════════════════════════════════
          FINANCEIRO (NDF, PUT, CALL e outras operações de hedge)
      ══════════════════════════════════════════════════════ */}
      {appView==="financeiro" && (()=>{
        const TIPOS = ["Todas","NDF","Put","Put Spread","Call","Call Spread","Collar","Seagull","CPR","Outro"];
        const STATUS_OPTS = ["Todas","Aberta","Liquidada"];
        const filtradas = financeiroRecords.filter(o =>
          (financeiroFiltroTipo==="Todas"||o.tipo===financeiroFiltroTipo) &&
          (financeiroFiltroStatus==="Todas"||o.status===financeiroFiltroStatus)
        );
        const abertas = financeiroRecords.filter(o=>o.status==="Aberta");
        const valorNocionalAberto = abertas.reduce((s,o)=>s+(o.quantidade||0)*(o.preco||0),0);
        const premioTotal = financeiroRecords.reduce((s,o)=>s+(o.premio||0),0);
        const resultadoRealizado = financeiroRecords.filter(o=>o.status==="Liquidada").reduce((s,o)=>s+(o.resultado||0),0);
        const cor = "#4527A0";
        return (
          <div style={{padding:"16px"}}>
            <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fit,minmax(170px,1fr))",gap:12,marginBottom:14}}>
              <div style={{background:"var(--t-bg-ffffff, #fff)",borderRadius:10,padding:14,boxShadow:"0 1px 4px rgba(0,0,0,0.08)"}}>
                <div style={{fontSize:11,color:"var(--t-fg-888888, #888)"}}>Operações abertas</div>
                <div style={{fontSize:18,fontWeight:800,color:cor}}>{abertas.length}</div>
              </div>
              <div style={{background:"var(--t-bg-ffffff, #fff)",borderRadius:10,padding:14,boxShadow:"0 1px 4px rgba(0,0,0,0.08)"}}>
                <div style={{fontSize:11,color:"var(--t-fg-888888, #888)"}}>Valor nocional (aberto)</div>
                <div style={{fontSize:18,fontWeight:800,color:cor}}>{fmt(valorNocionalAberto)}</div>
              </div>
              <div style={{background:"var(--t-bg-ffffff, #fff)",borderRadius:10,padding:14,boxShadow:"0 1px 4px rgba(0,0,0,0.08)"}}>
                <div style={{fontSize:11,color:"var(--t-fg-888888, #888)"}}>Prêmio total (pago/recebido)</div>
                <div style={{fontSize:18,fontWeight:800,color:cor}}>{fmt(premioTotal)}</div>
              </div>
              <div style={{background:"var(--t-bg-ffffff, #fff)",borderRadius:10,padding:14,boxShadow:"0 1px 4px rgba(0,0,0,0.08)"}}>
                <div style={{fontSize:11,color:"var(--t-fg-888888, #888)"}}>Resultado realizado</div>
                <div style={{fontSize:18,fontWeight:800,color:resultadoRealizado>=0?"var(--t-fg-2e7d32, #2e7d32)":"var(--t-fg-c62828, #c62828)"}}>{fmt(resultadoRealizado)}</div>
              </div>
            </div>

            <div style={{display:"flex",gap:8,marginBottom:14,alignItems:"center",flexWrap:"wrap"}}>
              <select value={financeiroFiltroTipo} onChange={e=>setFinanceiroFiltroTipo(e.target.value)} style={{padding:"6px 10px",border:"1px solid var(--t-bd-dddddd, #ddd)",borderRadius:6,fontSize:12}}>
                {TIPOS.map(t=><option key={t}>{t}</option>)}
              </select>
              <select value={financeiroFiltroStatus} onChange={e=>setFinanceiroFiltroStatus(e.target.value)} style={{padding:"6px 10px",border:"1px solid var(--t-bd-dddddd, #ddd)",borderRadius:6,fontSize:12}}>
                {STATUS_OPTS.map(s=><option key={s}>{s}</option>)}
              </select>
              <button onClick={()=>{setFinanceiroSubmitError("");setAddingOperacao(a=>!a);}}
                style={{padding:"6px 14px",background:"none",border:`1px dashed ${cor}`,color:cor,borderRadius:6,fontSize:11,cursor:"pointer"}}>+ Nova Operação</button>
            </div>

            <div style={{background:"var(--t-bg-ffffff, #fff)",borderRadius:10,overflow:"hidden",boxShadow:"0 1px 4px rgba(0,0,0,0.07)"}}>
              <div style={{overflowX:"auto"}}>
              <table style={{width:"100%",borderCollapse:"collapse",fontSize:12}}>
                <thead>
                  <tr style={{background:"var(--t-bg-ede7f6, #ede7f6)"}}>
                    {["Tipo","Ativo","Contraparte","Data Entrada","Vencimento","Quantidade","Unid.","Strike 1","Strike 2","Strike 3","Prêmio","Data Saída","Preço Saída","Status","Resultado","Obs",""].map(h=>(
                      <th key={h} style={{padding:"7px 9px",textAlign:["Tipo","Ativo","Contraparte","Data Entrada","Vencimento","Unid.","Data Saída","Status","Obs"].includes(h)?"left":"right",color:cor,fontSize:10,letterSpacing:1,textTransform:"uppercase",borderBottom:"1px solid #0002",whiteSpace:"nowrap"}}>{h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {filtradas.map((o,i)=>(
                    <tr key={o.id} style={{background:i%2===0?"var(--t-bg-ffffff, #fff)":"var(--t-bg-fafafa, #fafafa)"}}>
                      <td style={{padding:"6px 9px",fontWeight:600}}><RecEditCell recKey={"op|"+o.id} field="tipo" value={o.tipo} onCommit={val=>updateRecordField(setFinanceiroRecords,o.id,"tipo",val)}/></td>
                      <td style={{padding:"6px 9px"}}><RecEditCell recKey={"op|"+o.id} field="ativo" value={o.ativo} onCommit={val=>updateRecordField(setFinanceiroRecords,o.id,"ativo",val)}/></td>
                      <td style={{padding:"6px 9px"}}><RecEditCell recKey={"op|"+o.id} field="contraparte" value={o.contraparte} onCommit={val=>updateRecordField(setFinanceiroRecords,o.id,"contraparte",val)}/></td>
                      <td style={{padding:"6px 9px",color:"var(--t-fg-888888, #888)",fontSize:11}}><RecEditCell recKey={"op|"+o.id} field="data" value={o.data} onCommit={val=>updateRecordField(setFinanceiroRecords,o.id,"data",val)}/></td>
                      <td style={{padding:"6px 9px",color:"var(--t-fg-888888, #888)",fontSize:11}}><RecEditCell recKey={"op|"+o.id} field="vencimento" value={o.vencimento} onCommit={val=>updateRecordField(setFinanceiroRecords,o.id,"vencimento",val)}/></td>
                      <td style={{padding:"6px 9px",textAlign:"right"}}><RecEditCell recKey={"op|"+o.id} field="quantidade" type="number" align="right" value={fmtN(o.quantidade,2)} onCommit={val=>updateRecordField(setFinanceiroRecords,o.id,"quantidade",val,true)}/></td>
                      <td style={{padding:"6px 9px",color:"var(--t-fg-888888, #888)"}}><RecEditCell recKey={"op|"+o.id} field="unidade" value={o.unidade} onCommit={val=>updateRecordField(setFinanceiroRecords,o.id,"unidade",val)}/></td>
                      <td style={{padding:"6px 9px",textAlign:"right"}}><RecEditCell recKey={"op|"+o.id} field="preco" type="number" align="right" value={fmt(o.preco)} onCommit={val=>updateRecordField(setFinanceiroRecords,o.id,"preco",val,true)}/></td>
                      <td style={{padding:"6px 9px",textAlign:"right",color:"var(--t-fg-888888, #888)"}}><RecEditCell recKey={"op|"+o.id} field="strike2" type="number" align="right" value={o.strike2?fmt(o.strike2):""} onCommit={val=>updateRecordField(setFinanceiroRecords,o.id,"strike2",val,true)}/></td>
                      <td style={{padding:"6px 9px",textAlign:"right",color:"var(--t-fg-888888, #888)"}}><RecEditCell recKey={"op|"+o.id} field="strike3" type="number" align="right" value={o.strike3?fmt(o.strike3):""} onCommit={val=>updateRecordField(setFinanceiroRecords,o.id,"strike3",val,true)}/></td>
                      <td style={{padding:"6px 9px",textAlign:"right"}}><RecEditCell recKey={"op|"+o.id} field="premio" type="number" align="right" value={fmt(o.premio)} onCommit={val=>updateRecordField(setFinanceiroRecords,o.id,"premio",val,true)}/></td>
                      <td style={{padding:"6px 9px",color:"var(--t-fg-888888, #888)",fontSize:11}}><RecEditCell recKey={"op|"+o.id} field="dataSaida" value={o.dataSaida} onCommit={val=>updateRecordField(setFinanceiroRecords,o.id,"dataSaida",val)}/></td>
                      <td style={{padding:"6px 9px",textAlign:"right",color:"var(--t-fg-888888, #888)"}} title="Preencher recalcula o Resultado automaticamente"><RecEditCell recKey={"op|"+o.id} field="precoSaida" type="number" align="right" value={o.precoSaida?fmt(o.precoSaida):""} onCommit={val=>updatePrecoSaidaEComputar(o.id,val)}/></td>
                      <td style={{padding:"6px 9px"}}>
                        <select value={o.status} onChange={e=>updateRecordField(setFinanceiroRecords,o.id,"status",e.target.value)} style={{padding:"3px 5px",fontSize:11,border:"1px solid var(--t-bd-cccccc, #ccc)",borderRadius:3,color:o.status==="Aberta"?"var(--t-fg-1565c0, #1565C0)":"var(--t-fg-2e7d32, #2e7d32)",fontWeight:700}}>
                          <option value="Aberta">Aberta</option>
                          <option value="Liquidada">Liquidada</option>
                        </select>
                      </td>
                      <td style={{padding:"6px 9px",textAlign:"right",fontWeight:700,color:(o.resultado||0)>=0?"var(--t-fg-2e7d32, #2e7d32)":"var(--t-fg-c62828, #c62828)"}}><RecEditCell recKey={"op|"+o.id} field="resultado" type="number" align="right" value={fmt(o.resultado)} onCommit={val=>updateRecordField(setFinanceiroRecords,o.id,"resultado",val,true)}/></td>
                      <td style={{padding:"6px 9px",color:"var(--t-fg-aaaaaa, #aaa)",fontSize:11}}><RecEditCell recKey={"op|"+o.id} field="obs" value={o.obs} onCommit={val=>updateRecordField(setFinanceiroRecords,o.id,"obs",val)}/></td>
                      <td style={{padding:"6px 4px",textAlign:"center",whiteSpace:"nowrap"}}>
                        <button onClick={()=>{if(window.confirm("Remover operação?"))deleteRecord(setFinanceiroRecords,o.id);}} style={{background:"none",border:"none",cursor:"pointer",color:"#e57373",fontSize:14}}>✕</button>
                      </td>
                    </tr>
                  ))}
                  {addingOperacao && (
                    <tr style={{background:"var(--t-bg-fffde7, #fffde7)"}}>
                      <td style={{padding:"5px 6px"}}>
                        <select value={newOperacao.tipo} onChange={e=>setNewOperacao(p=>({...p,tipo:e.target.value,strike2:"",strike3:""}))} style={{width:"100%",padding:"3px 5px",fontSize:11,border:"1px solid var(--t-bd-cccccc, #ccc)",borderRadius:3}}>
                          <option value="NDF">NDF</option>
                          <option value="Put">Put</option>
                          <option value="Put Spread">Put Spread</option>
                          <option value="Call">Call</option>
                          <option value="Call Spread">Call Spread</option>
                          <option value="Collar">Collar</option>
                          <option value="Seagull">Seagull</option>
                          <option value="CPR">CPR</option>
                          <option value="Outro">Outro</option>
                        </select>
                      </td>
                      <td style={{padding:"5px 6px"}}><input placeholder="Ativo (ex: Dólar, Soja CBOT)" value={newOperacao.ativo} onChange={e=>setNewOperacao(p=>({...p,ativo:e.target.value}))} style={{width:"100%",padding:"3px 5px",fontSize:11,border:"1px solid var(--t-bd-cccccc, #ccc)",borderRadius:3}}/></td>
                      <td style={{padding:"5px 6px"}}><input placeholder="Contraparte" value={newOperacao.contraparte} onChange={e=>setNewOperacao(p=>({...p,contraparte:e.target.value}))} style={{width:"100%",padding:"3px 5px",fontSize:11,border:"1px solid var(--t-bd-cccccc, #ccc)",borderRadius:3}}/></td>
                      <td style={{padding:"5px 6px"}}><input placeholder="Data Entrada" value={newOperacao.data} onChange={e=>setNewOperacao(p=>({...p,data:e.target.value}))} style={{width:"100%",padding:"3px 5px",fontSize:11,border:"1px solid var(--t-bd-cccccc, #ccc)",borderRadius:3}}/></td>
                      <td style={{padding:"5px 6px"}}><input placeholder="Vencimento" value={newOperacao.vencimento} onChange={e=>setNewOperacao(p=>({...p,vencimento:e.target.value}))} style={{width:"100%",padding:"3px 5px",fontSize:11,border:"1px solid var(--t-bd-cccccc, #ccc)",borderRadius:3}}/></td>
                      <td style={{padding:"5px 6px"}}><input placeholder="Quantidade" type="number" step="any" value={newOperacao.quantidade} onChange={e=>setNewOperacao(p=>({...p,quantidade:e.target.value}))} style={{width:"100%",padding:"3px 5px",fontSize:11,border:"1px solid var(--t-bd-cccccc, #ccc)",borderRadius:3,textAlign:"right"}}/></td>
                      <td style={{padding:"5px 6px"}}><input placeholder="Unid." value={newOperacao.unidade} onChange={e=>setNewOperacao(p=>({...p,unidade:e.target.value}))} style={{width:"100%",padding:"3px 5px",fontSize:11,border:"1px solid var(--t-bd-cccccc, #ccc)",borderRadius:3}}/></td>
                      <td style={{padding:"5px 6px"}}><input placeholder={(TIPO_N_STRIKES[newOperacao.tipo]||1)>1?"Strike 1":"Strike"} type="number" step="any" value={newOperacao.preco} onChange={e=>setNewOperacao(p=>({...p,preco:e.target.value}))} style={{width:"100%",padding:"3px 5px",fontSize:11,border:"1px solid var(--t-bd-cccccc, #ccc)",borderRadius:3,textAlign:"right"}}/></td>
                      <td style={{padding:"5px 6px"}}>{(TIPO_N_STRIKES[newOperacao.tipo]||1)>=2 &&
                        <input placeholder="Strike 2" type="number" step="any" value={newOperacao.strike2} onChange={e=>setNewOperacao(p=>({...p,strike2:e.target.value}))} style={{width:"100%",padding:"3px 5px",fontSize:11,border:"1px solid var(--t-bd-cccccc, #ccc)",borderRadius:3,textAlign:"right"}}/>}</td>
                      <td style={{padding:"5px 6px"}}>{(TIPO_N_STRIKES[newOperacao.tipo]||1)>=3 &&
                        <input placeholder="Strike 3" type="number" step="any" value={newOperacao.strike3} onChange={e=>setNewOperacao(p=>({...p,strike3:e.target.value}))} style={{width:"100%",padding:"3px 5px",fontSize:11,border:"1px solid var(--t-bd-cccccc, #ccc)",borderRadius:3,textAlign:"right"}}/>}</td>
                      <td style={{padding:"5px 6px"}}><input placeholder="Prêmio (− se pago)" type="number" step="any" value={newOperacao.premio} onChange={e=>setNewOperacao(p=>({...p,premio:e.target.value}))} style={{width:"100%",padding:"3px 5px",fontSize:11,border:"1px solid var(--t-bd-cccccc, #ccc)",borderRadius:3,textAlign:"right"}}/></td>
                      <td style={{padding:"5px 6px"}}><input placeholder="Data Saída" value={newOperacao.dataSaida} onChange={e=>setNewOperacao(p=>({...p,dataSaida:e.target.value}))} style={{width:"100%",padding:"3px 5px",fontSize:11,border:"1px solid var(--t-bd-cccccc, #ccc)",borderRadius:3}}/></td>
                      <td style={{padding:"5px 6px"}}><input placeholder="Preço Saída" title="Preencher calcula o Resultado automaticamente" type="number" step="any" value={newOperacao.precoSaida} onChange={e=>setNewOperacao(p=>({...p,precoSaida:e.target.value}))} style={{width:"100%",padding:"3px 5px",fontSize:11,border:"1px solid var(--t-bd-cccccc, #ccc)",borderRadius:3,textAlign:"right"}}/></td>
                      <td style={{padding:"5px 6px"}}>
                        <select value={newOperacao.status} onChange={e=>setNewOperacao(p=>({...p,status:e.target.value}))} style={{width:"100%",padding:"3px 5px",fontSize:11,border:"1px solid var(--t-bd-cccccc, #ccc)",borderRadius:3}}>
                          <option value="Aberta">Aberta</option>
                          <option value="Liquidada">Liquidada</option>
                        </select>
                      </td>
                      <td style={{padding:"5px 6px"}}><input placeholder="Resultado (auto se Preço Saída)" type="number" step="any" value={newOperacao.resultado} onChange={e=>setNewOperacao(p=>({...p,resultado:e.target.value}))} style={{width:"100%",padding:"3px 5px",fontSize:11,border:"1px solid var(--t-bd-cccccc, #ccc)",borderRadius:3,textAlign:"right"}}/></td>
                      <td style={{padding:"5px 6px"}}><input placeholder="Obs" value={newOperacao.obs} onChange={e=>setNewOperacao(p=>({...p,obs:e.target.value}))} style={{width:"100%",padding:"3px 5px",fontSize:11,border:"1px solid var(--t-bd-cccccc, #ccc)",borderRadius:3}}/></td>
                      <td style={{padding:"5px 6px"}}>
                        <button onClick={submitOperacao} style={{background:cor,color:"#fff",border:"none",borderRadius:4,padding:"3px 8px",cursor:"pointer",fontSize:12,marginRight:3}}>✓</button>
                        <button onClick={()=>{setAddingOperacao(false);setFinanceiroSubmitError("");}} style={{background:"var(--t-bg-eeeeee, #eee)",border:"none",borderRadius:4,padding:"3px 6px",cursor:"pointer",fontSize:12}}>✕</button>
                      </td>
                    </tr>
                  )}
                  {addingOperacao && financeiroSubmitError && (
                    <tr style={{background:"var(--t-bg-fffde7, #fffde7)"}}>
                      <td colSpan={17} style={{padding:"2px 9px 8px",color:"var(--t-fg-c62828, #c62828)",fontSize:11,fontWeight:600}}>⚠ {financeiroSubmitError}</td>
                    </tr>
                  )}
                  {filtradas.length===0 && !addingOperacao && (
                    <tr><td colSpan={17} style={{padding:"20px",textAlign:"center",color:"var(--t-fg-bbbbbb, #bbb)",fontSize:12}}>Nenhuma operação financeira registrada ainda.</td></tr>
                  )}
                </tbody>
              </table>
              </div>
            </div>
          </div>
        );
      })()}

      {/* ══════════════════════════════════════════════════════
          COMISSÕES (adiantamentos + comissões apuradas, por safra)
      ══════════════════════════════════════════════════════ */}
      {appView==="comissoes" && (()=>{
        const safrasSet = new Set([...comissaoAdiant.map(a=>a.safra), ...comissaoRecords.map(c=>c.safra)].filter(Boolean));
        const comissaoSafrasList = Array.from(safrasSet).map(safra => {
          const adiantsS = comissaoAdiant.filter(a=>a.safra===safra);
          const itemsS = comissaoRecords.filter(c=>c.safra===safra);
          const totalAdiantS = adiantsS.reduce((s,a)=>s+(a.valor||0),0);
          const totalComissaoS = itemsS.reduce((s,c)=>s+(c.total||0),0);
          return { safra, totalAdiant:totalAdiantS, totalComissao:totalComissaoS, saldo:totalComissaoS-totalAdiantS };
        }).sort((a,b)=> a.safra===safraAtiva ? -1 : b.safra===safraAtiva ? 1 : b.safra.localeCompare(a.safra));

        if (!comissaoSafraSel) return (
          <div style={{padding:"16px"}}>
            <div style={{display:"flex",alignItems:"center",gap:8,marginBottom:14}}>
              <div style={{fontSize:13,color:"var(--t-fg-555555, #555)"}}>Gerente:</div>
              {editingGerenteNome ? (
                <input autoFocus defaultValue={gerenteNome}
                  onBlur={e=>{renomearGerente(e.target.value);setEditingGerenteNome(false);}}
                  onKeyDown={e=>{if(e.key==="Enter")e.target.blur();if(e.key==="Escape")setEditingGerenteNome(false);}}
                  style={{fontWeight:800,color:"var(--t-fg-5d4037, #5d4037)",border:"1px solid #8d6e63",borderRadius:5,padding:"2px 6px",fontSize:14}}/>
              ) : (<>
                <span style={{fontWeight:800,color:"var(--t-fg-5d4037, #5d4037)",fontSize:14}}>{gerenteNome}</span>
                <span onClick={()=>setEditingGerenteNome(true)} title="Renomear gerente" style={{cursor:"pointer",fontSize:12,color:"var(--t-fg-999999, #999)"}}>✏</span>
              </>)}
            </div>

            <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fill,minmax(220px,1fr))",gap:12,marginBottom:16}}>
              {comissaoSafrasList.map(s=>(
                <div key={s.safra} onClick={()=>setComissaoSafraSel(s.safra)}
                  style={{background:"var(--t-bg-ffffff, #fff)",borderRadius:10,padding:"16px",boxShadow:"0 1px 4px rgba(0,0,0,0.08)",cursor:"pointer",border:s.safra===safraAtiva?"2px solid #8d6e63":"1px solid transparent"}}>
                  <div style={{fontSize:26}}>🗂️</div>
                  <div style={{fontWeight:700,fontSize:14,marginTop:6,color:"var(--t-fg-1a3a1a, #1a3a1a)"}}>Safra {s.safra}</div>
                  <div style={{fontSize:11,color:"var(--t-fg-888888, #888)",marginTop:6}}>Comissão: {fmt(s.totalComissao)}</div>
                  <div style={{fontSize:11,color:"var(--t-fg-888888, #888)"}}>Adiantado: {fmt(s.totalAdiant)}</div>
                  <div style={{fontSize:14,fontWeight:800,marginTop:4,color:s.saldo>=0?"var(--t-fg-2e7d32, #2e7d32)":"var(--t-fg-c62828, #c62828)"}}>Saldo: {fmt(s.saldo)} {s.saldo>=0?"✓":"✗"}</div>
                </div>
              ))}
            </div>
            <div style={{background:"var(--t-bg-ffffff, #fff)",borderRadius:10,padding:"14px 18px",display:"flex",gap:8,alignItems:"center",boxShadow:"0 1px 4px rgba(0,0,0,0.08)"}}>
              <input placeholder="Nome da safra (ex: 26/27)" value={novaPastaNome} onChange={e=>setNovaPastaNome(e.target.value)}
                style={{flex:1,padding:"7px 10px",fontSize:12,border:"1px solid var(--t-bd-cccccc, #ccc)",borderRadius:6}}/>
              <button onClick={()=>{if(novaPastaNome.trim()){setComissaoSafraSel(novaPastaNome.trim());setNovaPastaNome("");}}}
                disabled={!novaPastaNome.trim()}
                style={{padding:"7px 14px",background:"#8d6e63",color:"#fff",border:"none",borderRadius:6,fontSize:12,cursor:"pointer",opacity:novaPastaNome.trim()?1:0.5}}>+ Nova pasta de safra</button>
            </div>
          </div>
        );

        const adiants = comissaoAdiant.filter(a=>a.safra===comissaoSafraSel);
        const items = comissaoRecords.filter(c=>c.safra===comissaoSafraSel);
        const totalAdiant = adiants.reduce((s,a)=>s+(a.valor||0),0);
        const totalComissao = items.reduce((s,c)=>s+(c.total||0),0);
        const saldo = totalComissao - totalAdiant;

        return (
          <div style={{padding:"16px"}}>
            <div style={{display:"flex",alignItems:"center",gap:6,marginBottom:14,fontSize:13,flexWrap:"wrap"}}>
              <span onClick={()=>setComissaoSafraSel(null)} style={{cursor:"pointer",fontWeight:600,color:"var(--t-fg-8d6e63, #8d6e63)"}}>🤝 Comissões — {gerenteNome}</span>
              <span style={{color:"var(--t-fg-bbbbbb, #bbb)"}}>›</span>
              <span style={{fontWeight:800,color:"var(--t-fg-8d6e63, #8d6e63)"}}>🗂️ Safra {comissaoSafraSel}</span>
              <button data-proxima-safra-comissao="1" onClick={()=>abrirProximaSafraComissao(comissaoSafraSel)}
                title="Fim de safra: abre a próxima com os mesmos produtos (quantidades zeradas) e leva o saldo devedor desta como adiantamento"
                style={{marginLeft:"auto",padding:"6px 12px",background:"#8d6e63",color:"#fff",border:"none",borderRadius:6,fontSize:12,fontWeight:700,cursor:"pointer"}}>➕ Abrir próxima safra</button>
            </div>

            <div style={{fontWeight:700,fontSize:13,color:"var(--t-fg-5d4037, #5d4037)",marginBottom:8,marginTop:4}}>Adiantamentos</div>
            <div style={{background:"var(--t-bg-ffffff, #fff)",borderRadius:10,overflow:"hidden",boxShadow:"0 1px 4px rgba(0,0,0,0.07)",marginBottom:16}}>
              <div style={{overflowX:"auto"}}>
              <table style={{width:"100%",borderCollapse:"collapse",fontSize:12}}>
                <thead>
                  <tr style={{background:"var(--t-bg-efebe9, #efebe9)"}}>
                    {["Data","Valor (R$)","Obs",""].map(h=>(
                      <th key={h} style={{padding:"7px 9px",textAlign:h==="Valor (R$)"?"right":"left",color:"var(--t-fg-5d4037, #5d4037)",fontSize:10,letterSpacing:1,textTransform:"uppercase",borderBottom:"1px solid #0002",whiteSpace:"nowrap"}}>{h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {adiants.map((a,i)=>(
                    <tr key={a.id} style={{background:i%2===0?"var(--t-bg-ffffff, #fff)":"var(--t-bg-fafafa, #fafafa)"}}>
                      <td style={{padding:"6px 9px",color:"var(--t-fg-888888, #888)",fontSize:11}}><RecEditCell recKey={"adiant|"+a.id} field="data" value={a.data} onCommit={val=>updateRecordField(setComissaoAdiant,a.id,"data",val)}/></td>
                      <td style={{padding:"6px 9px",textAlign:"right"}}><RecEditCell recKey={"adiant|"+a.id} field="valor" type="number" align="right" value={fmt(a.valor)} onCommit={val=>updateRecordField(setComissaoAdiant,a.id,"valor",val,true)}/></td>
                      <td style={{padding:"6px 9px",color:"var(--t-fg-aaaaaa, #aaa)",fontSize:11}}><RecEditCell recKey={"adiant|"+a.id} field="obs" value={a.obs} onCommit={val=>updateRecordField(setComissaoAdiant,a.id,"obs",val)}/></td>
                      <td style={{padding:"6px 4px",textAlign:"center"}}>
                        <button onClick={()=>{if(window.confirm("Remover adiantamento?"))deleteRecord(setComissaoAdiant,a.id);}} style={{background:"none",border:"none",cursor:"pointer",color:"#e57373",fontSize:14}}>✕</button>
                      </td>
                    </tr>
                  ))}
                  {addingAdiant && (
                    <tr style={{background:"var(--t-bg-fffde7, #fffde7)"}}>
                      <td style={{padding:"5px 6px"}}><input placeholder="Data" value={newAdiant.data} onChange={e=>setNewAdiant(p=>({...p,data:e.target.value}))} style={{width:"100%",padding:"3px 5px",fontSize:11,border:"1px solid var(--t-bd-cccccc, #ccc)",borderRadius:3}}/></td>
                      <td style={{padding:"5px 6px"}}><input placeholder="Valor" type="number" step="any" value={newAdiant.valor} onChange={e=>setNewAdiant(p=>({...p,valor:e.target.value}))} style={{width:"100%",padding:"3px 5px",fontSize:11,border:"1px solid var(--t-bd-cccccc, #ccc)",borderRadius:3,textAlign:"right"}}/></td>
                      <td style={{padding:"5px 6px"}}><input placeholder="Obs" value={newAdiant.obs} onChange={e=>setNewAdiant(p=>({...p,obs:e.target.value}))} style={{width:"100%",padding:"3px 5px",fontSize:11,border:"1px solid var(--t-bd-cccccc, #ccc)",borderRadius:3}}/></td>
                      <td style={{padding:"5px 6px"}}>
                        <button onClick={submitAdiant} style={{background:"#8d6e63",color:"#fff",border:"none",borderRadius:4,padding:"3px 8px",cursor:"pointer",fontSize:12,marginRight:3}}>✓</button>
                        <button onClick={()=>{setAddingAdiant(false);setComissaoSubmitError("");}} style={{background:"var(--t-bg-eeeeee, #eee)",border:"none",borderRadius:4,padding:"3px 6px",cursor:"pointer",fontSize:12}}>✕</button>
                      </td>
                    </tr>
                  )}
                  {addingAdiant && comissaoSubmitError && (
                    <tr style={{background:"var(--t-bg-fffde7, #fffde7)"}}><td colSpan={4} style={{padding:"2px 9px 8px",color:"var(--t-fg-c62828, #c62828)",fontSize:11,fontWeight:600}}>⚠ {comissaoSubmitError}</td></tr>
                  )}
                  {adiants.length===0 && !addingAdiant && (
                    <tr><td colSpan={4} style={{padding:"16px",textAlign:"center",color:"var(--t-fg-bbbbbb, #bbb)",fontSize:12}}>Nenhum adiantamento registrado.</td></tr>
                  )}
                  <tr style={{background:"var(--t-bg-efebe9, #efebe9)",fontWeight:800}}>
                    <td style={{padding:"7px 9px"}}>TOTAL ADIANTAMENTOS</td>
                    <td style={{padding:"7px 9px",textAlign:"right"}}>{fmt(totalAdiant)}</td>
                    <td colSpan={2}/>
                  </tr>
                </tbody>
              </table>
              </div>
              <div style={{padding:"8px 12px"}}>
                <button onClick={()=>{setAddingAdiant(a=>!a);setComissaoSubmitError("");}} style={{padding:"6px 14px",background:"none",border:"1px dashed #8d6e63",color:"var(--t-fg-8d6e63, #8d6e63)",borderRadius:6,fontSize:11,cursor:"pointer"}}>+ Adiantamento</button>
              </div>
            </div>

            <div style={{fontWeight:700,fontSize:13,color:"var(--t-fg-5d4037, #5d4037)",marginBottom:8}}>Comissões</div>
            <div style={{background:"var(--t-bg-ffffff, #fff)",borderRadius:10,overflow:"hidden",boxShadow:"0 1px 4px rgba(0,0,0,0.07)",marginBottom:16}}>
              <div style={{overflowX:"auto"}}>
              <table style={{width:"100%",borderCollapse:"collapse",fontSize:12}}>
                <thead>
                  <tr style={{background:"var(--t-bg-efebe9, #efebe9)"}}>
                    {["Produto","Qtd (sc)","Preço Unit. (R$)","Total (R$)","Obs",""].map(h=>(
                      <th key={h} style={{padding:"7px 9px",textAlign:h==="Produto"||h==="Obs"?"left":"right",color:"var(--t-fg-5d4037, #5d4037)",fontSize:10,letterSpacing:1,textTransform:"uppercase",borderBottom:"1px solid #0002",whiteSpace:"nowrap"}}>{h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {items.map((c,i)=>(
                    <tr key={c.id} style={{background:i%2===0?"var(--t-bg-ffffff, #fff)":"var(--t-bg-fafafa, #fafafa)"}}>
                      <td style={{padding:"6px 9px",fontWeight:600}}><RecEditCell recKey={"com|"+c.id} field="produto" value={c.produto} onCommit={val=>updateRecordField(setComissaoRecords,c.id,"produto",val)}/></td>
                      <td style={{padding:"6px 9px",textAlign:"right",color:"var(--t-fg-888888, #888)"}}><RecEditCell recKey={"com|"+c.id} field="qtd" type="number" align="right" value={c.qtd?fmtN(c.qtd,2):""} onCommit={val=>updateComissaoQtdPreco(c.id,"qtd",val)}/></td>
                      <td style={{padding:"6px 9px",textAlign:"right",color:"var(--t-fg-888888, #888)"}}><RecEditCell recKey={"com|"+c.id} field="precoUnit" type="number" align="right" value={c.precoUnit?fmt(c.precoUnit):""} onCommit={val=>updateComissaoQtdPreco(c.id,"precoUnit",val)}/></td>
                      <td style={{padding:"6px 9px",textAlign:"right",fontWeight:700,color:"var(--t-fg-5d4037, #5d4037)"}}><RecEditCell recKey={"com|"+c.id} field="total" type="number" align="right" value={fmt(c.total)} onCommit={val=>updateRecordField(setComissaoRecords,c.id,"total",val,true)}/></td>
                      <td style={{padding:"6px 9px",color:"var(--t-fg-aaaaaa, #aaa)",fontSize:11}}><RecEditCell recKey={"com|"+c.id} field="obs" value={c.obs} onCommit={val=>updateRecordField(setComissaoRecords,c.id,"obs",val)}/></td>
                      <td style={{padding:"6px 4px",textAlign:"center"}}>
                        <button onClick={()=>{if(window.confirm("Remover comissão?"))deleteRecord(setComissaoRecords,c.id);}} style={{background:"none",border:"none",cursor:"pointer",color:"#e57373",fontSize:14}}>✕</button>
                      </td>
                    </tr>
                  ))}
                  {addingComissaoItem && (
                    <tr style={{background:"var(--t-bg-fffde7, #fffde7)"}}>
                      <td style={{padding:"5px 6px"}}><input placeholder="Produto" value={newComissaoItem.produto} onChange={e=>setNewComissaoItem(p=>({...p,produto:e.target.value}))} style={{width:"100%",padding:"3px 5px",fontSize:11,border:"1px solid var(--t-bd-cccccc, #ccc)",borderRadius:3}}/></td>
                      <td style={{padding:"5px 6px"}}><input placeholder="Qtd" type="text" inputMode="decimal" value={newComissaoItem.qtd} onChange={e=>{
                        const qtd = e.target.value;
                        setNewComissaoItem(p=>{
                          const q = parseNumBR(qtd)||0, pu = parseNumBR(p.precoUnit)||0;
                          return {...p, qtd, total: (q>0 && pu>0) ? (q*pu).toFixed(2).replace(".",",") : p.total};
                        });
                      }} style={{width:"100%",padding:"3px 5px",fontSize:11,border:"1px solid var(--t-bd-cccccc, #ccc)",borderRadius:3,textAlign:"right"}}/></td>
                      <td style={{padding:"5px 6px"}}><input placeholder="Preço Unit." type="text" inputMode="decimal" value={newComissaoItem.precoUnit} onChange={e=>{
                        const precoUnit = e.target.value;
                        setNewComissaoItem(p=>{
                          const q = parseNumBR(p.qtd)||0, pu = parseNumBR(precoUnit)||0;
                          return {...p, precoUnit, total: (q>0 && pu>0) ? (q*pu).toFixed(2).replace(".",",") : p.total};
                        });
                      }} style={{width:"100%",padding:"3px 5px",fontSize:11,border:"1px solid var(--t-bd-cccccc, #ccc)",borderRadius:3,textAlign:"right"}}/></td>
                      <td style={{padding:"5px 6px"}}><input placeholder="Total (se não tiver Qtd/Preço)" type="text" inputMode="decimal" value={newComissaoItem.total} onChange={e=>setNewComissaoItem(p=>({...p,total:e.target.value}))} style={{width:"100%",padding:"3px 5px",fontSize:11,border:"1px solid var(--t-bd-cccccc, #ccc)",borderRadius:3,textAlign:"right"}}/></td>
                      <td style={{padding:"5px 6px"}}><input placeholder="Obs" value={newComissaoItem.obs} onChange={e=>setNewComissaoItem(p=>({...p,obs:e.target.value}))} style={{width:"100%",padding:"3px 5px",fontSize:11,border:"1px solid var(--t-bd-cccccc, #ccc)",borderRadius:3}}/></td>
                      <td style={{padding:"5px 6px"}}>
                        <button onClick={submitComissaoItem} style={{background:"#8d6e63",color:"#fff",border:"none",borderRadius:4,padding:"3px 8px",cursor:"pointer",fontSize:12,marginRight:3}}>✓</button>
                        <button onClick={()=>{setAddingComissaoItem(false);setComissaoSubmitError("");}} style={{background:"var(--t-bg-eeeeee, #eee)",border:"none",borderRadius:4,padding:"3px 6px",cursor:"pointer",fontSize:12}}>✕</button>
                      </td>
                    </tr>
                  )}
                  {addingComissaoItem && comissaoSubmitError && (
                    <tr style={{background:"var(--t-bg-fffde7, #fffde7)"}}><td colSpan={6} style={{padding:"2px 9px 8px",color:"var(--t-fg-c62828, #c62828)",fontSize:11,fontWeight:600}}>⚠ {comissaoSubmitError}</td></tr>
                  )}
                  {items.length===0 && !addingComissaoItem && (
                    <tr><td colSpan={6} style={{padding:"16px",textAlign:"center",color:"var(--t-fg-bbbbbb, #bbb)",fontSize:12}}>Nenhuma comissão registrada.</td></tr>
                  )}
                  <tr style={{background:"var(--t-bg-efebe9, #efebe9)",fontWeight:800}}>
                    <td colSpan={3} style={{padding:"7px 9px"}}>TOTAL COMISSÕES</td>
                    <td style={{padding:"7px 9px",textAlign:"right"}}>{fmt(totalComissao)}</td>
                    <td colSpan={2}/>
                  </tr>
                </tbody>
              </table>
              </div>
              <div style={{padding:"8px 12px"}}>
                <button onClick={()=>{setAddingComissaoItem(a=>!a);setComissaoSubmitError("");}} style={{padding:"6px 14px",background:"none",border:"1px dashed #8d6e63",color:"var(--t-fg-8d6e63, #8d6e63)",borderRadius:6,fontSize:11,cursor:"pointer"}}>+ Comissão</button>
              </div>
            </div>

            <div style={{background:"var(--t-bg-ffffff, #fff)",borderRadius:10,padding:"16px 18px",boxShadow:"0 1px 4px rgba(0,0,0,0.08)"}}>
              <div style={{fontWeight:700,fontSize:13,color:"var(--t-fg-5d4037, #5d4037)",marginBottom:10}}>Apuração do saldo</div>
              <div style={{display:"flex",justifyContent:"space-between",fontSize:13,padding:"4px 0"}}><span>(+) Total Comissões</span><span style={{fontWeight:700}}>{fmt(totalComissao)}</span></div>
              <div style={{display:"flex",justifyContent:"space-between",fontSize:13,padding:"4px 0"}}><span>(−) Total Adiantamentos</span><span style={{fontWeight:700}}>{fmt(totalAdiant)}</span></div>
              <div style={{borderTop:"1px solid var(--t-bd-eeeeee, #eee)",marginTop:6,paddingTop:8,display:"flex",justifyContent:"space-between",fontSize:15}}>
                <span style={{fontWeight:800}}>SALDO FINAL</span>
                <span style={{fontWeight:800,color:saldo>=0?"var(--t-fg-2e7d32, #2e7d32)":"var(--t-fg-c62828, #c62828)"}}>{fmt(saldo)} {saldo>=0?"✓":"✗"}</span>
              </div>
            </div>
          </div>
        );
      })()}

      {/* ══════════════════════════════════════════════════════
          PLUVIOMETRIA (controle de chuva por lote, por safra)
      ══════════════════════════════════════════════════════ */}
      {appView==="chuva" && (()=>{
        const safrasSet = new Set(chuvaRecords.map(r=>r.safra).filter(Boolean));
        // Cada lote é um posto de leitura próprio (um pluviômetro), não uma fração da mesma chuva
        // — somar as leituras de postos diferentes juntas não representa milímetro nenhum real
        // (289 mm somando 4 postos não quer dizer que choveu 289 mm em lugar nenhum). O número que
        // faz sentido pra safra inteira é a MÉDIA entre os totais de cada posto: quanto choveu, em
        // média, nos pontos que a fazenda mede. Total por posto primeiro, média dos totais depois.
        const chuvaSafrasList = Array.from(safrasSet).map(safra => {
          const recs = chuvaRecords.filter(r=>r.safra===safra);
          const totalPorLote = {};
          recs.forEach(r => { totalPorLote[r.lote] = (totalPorLote[r.lote]||0) + (r.mm||0); });
          const totais = Object.values(totalPorLote);
          const media = totais.length ? totais.reduce((a,b)=>a+b,0)/totais.length : 0;
          return { safra, media, lotes: totais.length, count: recs.length };
        }).sort((a,b)=> a.safra===safraAtiva ? -1 : b.safra===safraAtiva ? 1 : b.safra.localeCompare(a.safra));

        if (!chuvaSafraSel) return (
          <div style={{padding:"16px"}}>
            <div style={{fontSize:12,color:"var(--t-fg-888888, #888)",marginBottom:12}}>Safra agrícola: agosto a julho do ano seguinte.</div>
            <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fill,minmax(220px,1fr))",gap:12,marginBottom:16}}>
              {chuvaSafrasList.map(s=>(
                <div key={s.safra} onClick={()=>setChuvaSafraSel(s.safra)}
                  style={{background:"var(--t-bg-ffffff, #fff)",borderRadius:10,padding:"16px",boxShadow:"0 1px 4px rgba(0,0,0,0.08)",cursor:"pointer",border:s.safra===safraAtiva?"2px solid #0288D1":"1px solid transparent"}}>
                  <div style={{fontSize:26}}>🌧️</div>
                  <div style={{fontWeight:700,fontSize:14,marginTop:6,color:"var(--t-fg-1a3a1a, #1a3a1a)"}}>Safra {s.safra}</div>
                  <div style={{fontSize:11,color:"var(--t-fg-888888, #888)",marginTop:6}}>{s.count} lançamento{s.count===1?"":"s"} · {s.lotes} lote{s.lotes===1?"":"s"}</div>
                  <div style={{fontSize:14,fontWeight:800,marginTop:4,color:"var(--t-fg-0288d1, #0288D1)"}}>{fmtN(s.media,1)} mm</div>
                  <div style={{fontSize:9,color:"var(--t-fg-aaaaaa, #aaa)"}}>média entre os lotes</div>
                </div>
              ))}
            </div>
            <div style={{background:"var(--t-bg-ffffff, #fff)",borderRadius:10,padding:"14px 18px",display:"flex",gap:8,alignItems:"center",boxShadow:"0 1px 4px rgba(0,0,0,0.08)"}}>
              <input placeholder="Nome da safra (ex: 26/27)" value={novaPastaNome} onChange={e=>setNovaPastaNome(e.target.value)}
                style={{flex:1,padding:"7px 10px",fontSize:12,border:"1px solid var(--t-bd-cccccc, #ccc)",borderRadius:6}}/>
              <button onClick={()=>{if(novaPastaNome.trim()){setChuvaSafraSel(novaPastaNome.trim());setNovaPastaNome("");}}}
                disabled={!novaPastaNome.trim()}
                style={{padding:"7px 14px",background:"#0288D1",color:"#fff",border:"none",borderRadius:6,fontSize:12,cursor:"pointer",opacity:novaPastaNome.trim()?1:0.5}}>+ Nova pasta de safra</button>
            </div>
          </div>
        );

        const lotesExistentes = Array.from(new Set([...LOTES_CHUVA_PADRAO, ...chuvaRecords.filter(r=>r.safra===chuvaSafraSel).map(r=>r.lote)]));
        const recsLote = chuvaRecords.filter(r=>r.safra===chuvaSafraSel && r.lote===chuvaLoteTab);

        // ── Lançar por voz ──
        const SpeechRec = typeof window !== "undefined" ? (window.SpeechRecognition || window.webkitSpeechRecognition) : null;
        const jaLancado = (lote, data) => chuvaRecords.filter(r=>r.safra===chuvaSafraSel && r.lote===lote && (r.data||"").trim()===data).reduce((a,r)=>a+(Number(r.mm)||0),0);
        const lerVoz = (textoOpcional) => {
          const txt = typeof textoOpcional === "string" ? textoOpcional : vozTexto;
          const r = lerChuvaFalada(txt, new Date(), lotesExistentes);
          setVozMsg("");
          setVozPrevia({ avisos:r.avisos, itens:r.itens.map(x=>{ const ja = jaLancado(x.lote, x.data); return { ...x, mm:String(x.mm).replace(".",","), jaTem:ja, incluir:!ja }; }) });
        };
        const mudarItemVoz = (i, mud) => setVozPrevia(p => {
          const itens = p.itens.map((x,j) => j!==i ? x : { ...x, ...mud });
          const it = itens[i]; it.jaTem = jaLancado(it.lote, (it.data||"").trim());
          return { ...p, itens };
        });
        const lancarVoz = () => {
          const ok = vozPrevia.itens.filter(x=>x.incluir);
          const ruim = ok.find(x => !parseDataBR((x.data||"").trim()) || !(parseNumBR(x.mm) >= 0));
          if (ruim) { setVozMsg(`Confira a linha do ${ruim.lote}: data no formato dd/mm/aaaa e milímetros em número.`); return; }
          ok.forEach(x => addRecord(setChuvaRecords, { safra:chuvaSafraSel, lote:x.lote, data:x.data.trim(), mm:parseNumBR(x.mm)||0, obs:"por voz" }));
          setVozPrevia(null); setVozTexto("");
          setVozMsg(`✓ ${ok.length} chuva${ok.length===1?"":"s"} lançada${ok.length===1?"":"s"}: ${ok.map(x=>`${x.lote} ${String(x.mm)} mm (${x.data.slice(0,5)})`).join(", ")}.`);
        };
        const comecarAOuvir = () => {
          try {
            const rec = new SpeechRec();
            rec.lang = "pt-BR"; rec.interimResults = false; rec.continuous = false; rec.maxAlternatives = 1;
            rec.onresult = ev => {
              const falado = Array.from(ev.results).map(r=>r[0].transcript).join(" ");
              const novo = (vozTexto.trim() ? vozTexto.trim() + ", " : "") + falado;
              setVozTexto(novo); lerVoz(novo);
            };
            rec.onerror = ev => setVozMsg(ev.error === "not-allowed" ? "O microfone não foi liberado. Libere nas permissões do navegador ou use o microfone do teclado." : `Não deu pra ouvir (${ev.error}). Tente de novo ou use o microfone do teclado.`);
            rec.onend = () => setVozOuvindo(false);
            vozRecRef.current = rec; setVozMsg(""); setVozOuvindo(true); rec.start();
          } catch (e) { setVozOuvindo(false); setVozMsg("Este navegador não deixou usar o microfone. Use o microfone do teclado."); }
        };
        const pararDeOuvir = () => { try { vozRecRef.current && vozRecRef.current.stop(); } catch (e) {} setVozOuvindo(false); };
        const totalLote = recsLote.reduce((s,r)=>s+(r.mm||0),0);
        const maiorChuva = recsLote.reduce((m,r)=>Math.max(m,r.mm||0),0);

        const porMes = {};
        recsLote.forEach(r => {
          const d = parseDataBR(r.data);
          const key = d ? `${String(d.getMonth()+1).padStart(2,"0")}/${d.getFullYear()}` : "Data inválida";
          const sortKey = d ? d.getFullYear()*12+d.getMonth() : -1;
          if (!porMes[key]) porMes[key] = { mes:key, total:0, sortKey };
          porMes[key].total += r.mm||0;
        });
        const mesesList = Object.values(porMes).sort((a,b)=>a.sortKey-b.sortKey);

        // Em ordem de data (não de lançamento), nas barras E na tabela: uma chuva esquecida e
        // lançada depois (o dia 17 lançado depois do 18) se encaixa no lugar certo. Data que não
        // dá pra ler vai pro fim, pra ser vista e corrigida.
        const diasOrdenados = [...recsLote].sort((a,b) => {
          const da = parseDataBR(a.data), db = parseDataBR(b.data);
          return (da?da.getTime():Infinity) - (db?db.getTime():Infinity);
        });
        const maxMmDia = Math.max(...diasOrdenados.map(r=>r.mm||0), 1);

        // Chuva por lua: média dos lotes da safra, de 1º do mês da primeira chuva até hoje.
        const recsSafraChuva = chuvaRecords.filter(r=>r.safra===chuvaSafraSel);
        const chavePrev = localFazenda ? `${chuvaSafraSel}|${localFazenda.lat}|${localFazenda.lon}` : "";
        const prevValida = previsaoChuva.chave === chavePrev && previsaoChuva.dados ? previsaoChuva.dados : null;
        const analiseLua = analiseChuvaPorLua(recsSafraChuva, prevValida);
        const buscarPrevisao = async () => {
          if (!localFazenda || !analiseLua) return;
          setPrevisaoChuva({ chave:chavePrev, dados:null, erro:"", carregando:true });
          try {
            const dados = await buscarPrevisaoChuva(localFazenda.lat, localFazenda.lon, analiseLua.inicio, analiseLua.fim);
            setPrevisaoChuva({ chave:chavePrev, dados, erro:"", carregando:false });
          } catch (e) {
            setPrevisaoChuva({ chave:chavePrev, dados:null, erro:`Não deu pra buscar a previsão: ${e.message}. Confira a internet e tente de novo.`, carregando:false });
          }
        };
        const usarLocalAtual = () => {
          if (!navigator.geolocation) { setPrevisaoChuva(p=>({...p, erro:"Este aparelho não informa a localização. Cole as coordenadas do Google Maps."})); return; }
          navigator.geolocation.getCurrentPosition(
            pos => { setLocalFazenda({ lat:+pos.coords.latitude.toFixed(4), lon:+pos.coords.longitude.toFixed(4) }); setPrevisaoChuva({ chave:"", dados:null, erro:"", carregando:false }); },
            () => setPrevisaoChuva(p=>({...p, erro:"A localização não foi liberada. Cole as coordenadas do Google Maps."})),
            { enableHighAccuracy:false, timeout:15000 });
        };
        const maxSemanaLua = analiseLua ? Math.max(1, ...analiseLua.semanas.map(s=>Math.max(s.media, s.previsto||0))) : 1;
        const corFase = f => tc("#" + (COR_FASE_LUA[f] || "555555"), "fg");

        return (
          <div style={{padding:"16px"}}>
            <div style={{display:"flex",alignItems:"center",gap:6,marginBottom:14,fontSize:13,flexWrap:"wrap"}}>
              <span onClick={()=>setChuvaSafraSel(null)} style={{cursor:"pointer",fontWeight:600,color:"var(--t-fg-0288d1, #0288D1)"}}>🌧️ Pluviometria</span>
              <span style={{color:"var(--t-fg-bbbbbb, #bbb)"}}>›</span>
              <span style={{fontWeight:800,color:"var(--t-fg-0288d1, #0288D1)"}}>Safra {chuvaSafraSel}</span>
            </div>

            <div data-chuva-voz style={{background:"var(--t-bg-ffffff, #fff)",borderRadius:10,padding:"12px 16px",boxShadow:"0 1px 4px rgba(0,0,0,0.08)",marginBottom:14,border:"1px solid var(--t-bd-b3e5fc, #b3e5fc)"}}>
              <div style={{display:"flex",alignItems:"center",gap:8,flexWrap:"wrap",marginBottom:6}}>
                <div style={{fontWeight:700,fontSize:13,color:"var(--t-fg-0277bd, #0277bd)",flex:"1 1 auto"}}>Lançar chuva</div>
                {SpeechRec && (
                  <button data-voz-falar onClick={vozOuvindo ? pararDeOuvir : comecarAOuvir} title={vozOuvindo ? "Parar" : "Falar"}
                    style={{width:40,height:40,background:vozOuvindo?"#c62828":"#0288D1",color:"#fff",border:"none",borderRadius:"50%",fontSize:18,cursor:"pointer",lineHeight:1}}>
                    {vozOuvindo ? "⏹" : "🎤"}</button>
                )}
              </div>
              <textarea data-voz-texto value={vozTexto} onChange={e=>{setVozTexto(e.target.value);setVozPrevia(null);}} rows={2}
                placeholder="Dia 28, lote 11 15 mm, lote 13 12…"
                style={{width:"100%",boxSizing:"border-box",padding:"8px 10px",fontSize:12,border:"1px solid var(--t-bd-cccccc, #ccc)",borderRadius:6,resize:"vertical",fontFamily:"inherit"}}/>
              <div style={{display:"flex",gap:8,alignItems:"center",marginTop:6,flexWrap:"wrap"}}>
                <button data-voz-ler onClick={lerVoz} disabled={!vozTexto.trim()}
                  style={{padding:"6px 14px",background:"var(--t-bg-ffffff, #fff)",border:"1px solid #0288D1",color:"var(--t-fg-0288d1, #0288D1)",borderRadius:6,fontSize:12,cursor:"pointer",fontWeight:600,opacity:vozTexto.trim()?1:0.5}}>Conferir</button>
              </div>
              {vozMsg && <div style={{fontSize:11,color:vozMsg.startsWith("✓")?"var(--t-fg-2e7d32, #2e7d32)":"var(--t-fg-c62828, #c62828)",marginTop:6,fontWeight:600}}>{vozMsg}</div>}
              {vozPrevia && (
                <div data-voz-previa style={{marginTop:10}}>
                  {vozPrevia.avisos.map((a,i)=><div key={i} style={{fontSize:11,color:"var(--t-fg-e65100, #E65100)",marginBottom:4}}>⚠ {a}</div>)}
                  {vozPrevia.itens.length===0 ? (
                    <div style={{fontSize:12,color:"var(--t-fg-c62828, #c62828)"}}>Não achei nenhuma chuva no texto. Fale o lote e os milímetros, ex: "lote 11 15 milímetros".</div>
                  ) : (
                    <>
                      <table style={{width:"100%",borderCollapse:"collapse",fontSize:12}}>
                        <thead><tr style={{background:"var(--t-bg-e1f5fe, #e1f5fe)"}}>
                          {["","Data","Lote","Mm",""].map((h,i)=><th key={i} style={{padding:"5px 6px",textAlign:i===3?"right":"left",color:"var(--t-fg-0277bd, #0277bd)",fontSize:10,textTransform:"uppercase"}}>{h}</th>)}
                        </tr></thead>
                        <tbody>
                          {vozPrevia.itens.map((it,i)=>(
                            <tr key={i} style={{borderTop:"1px solid var(--t-bd-eeeeee, #eee)",opacity:it.incluir?1:0.5}}>
                              <td style={{padding:"4px 6px"}}><input type="checkbox" checked={it.incluir} onChange={e=>mudarItemVoz(i,{incluir:e.target.checked})}/></td>
                              <td style={{padding:"4px 6px"}}><input value={it.data} onChange={e=>mudarItemVoz(i,{data:e.target.value})} style={{width:92,padding:"3px 5px",fontSize:12,border:"1px solid var(--t-bd-dddddd, #ddd)",borderRadius:4}}/></td>
                              <td style={{padding:"4px 6px"}}>
                                <select value={it.lote} onChange={e=>mudarItemVoz(i,{lote:e.target.value})} style={{padding:"3px 4px",fontSize:12,border:"1px solid var(--t-bd-dddddd, #ddd)",borderRadius:4}}>
                                  {Array.from(new Set([...lotesExistentes, it.lote])).map(l=><option key={l} value={l}>{l}</option>)}
                                </select>
                              </td>
                              <td style={{padding:"4px 6px",textAlign:"right"}}><input inputMode="decimal" value={it.mm} onChange={e=>mudarItemVoz(i,{mm:e.target.value})} style={{width:60,padding:"3px 5px",fontSize:12,border:"1px solid var(--t-bd-dddddd, #ddd)",borderRadius:4,textAlign:"right"}}/></td>
                              <td style={{padding:"4px 6px",fontSize:10,color:"var(--t-fg-e65100, #E65100)"}}>{it.jaTem ? `já lançado: ${fmtN(it.jaTem,1)} mm` : ""}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                      <div style={{display:"flex",gap:8,marginTop:8}}>
                        <button data-voz-lancar onClick={lancarVoz} disabled={!vozPrevia.itens.some(x=>x.incluir)}
                          style={{padding:"7px 16px",background:"#2e7d32",color:"#fff",border:"none",borderRadius:6,fontSize:12,cursor:"pointer",fontWeight:700,opacity:vozPrevia.itens.some(x=>x.incluir)?1:0.5}}>
                          ✓ Lançar {vozPrevia.itens.filter(x=>x.incluir).length} chuva{vozPrevia.itens.filter(x=>x.incluir).length===1?"":"s"}</button>
                        <button onClick={()=>{setVozPrevia(null);}} style={{padding:"7px 12px",background:"var(--t-bg-eeeeee, #eee)",border:"none",borderRadius:6,fontSize:12,cursor:"pointer"}}>Cancelar</button>
                      </div>
                    </>
                  )}
                </div>
              )}
            </div>

            <div style={{display:"flex",gap:6,marginBottom:14,flexWrap:"wrap"}}>
              {lotesExistentes.map(l=>(
                <button key={l} onClick={()=>setChuvaLoteTab(l)}
                  style={{padding:"7px 16px",background:chuvaLoteTab===l?"#0288D1":"var(--t-bg-ffffff, #fff)",border:`1px solid ${chuvaLoteTab===l?"#0288D1":"var(--t-bd-dddddd, #ddd)"}`,borderRadius:20,color:chuvaLoteTab===l?"#fff":"var(--t-fg-555555, #555)",fontSize:12,cursor:"pointer",fontWeight:chuvaLoteTab===l?700:400}}>{l}</button>
              ))}
            </div>
            <div style={{display:"flex",gap:8,marginBottom:14,alignItems:"center"}}>
              <input placeholder="Novo lote" value={novoLoteChuvaNome} onChange={e=>setNovoLoteChuvaNome(e.target.value)}
                style={{padding:"6px 10px",fontSize:12,border:"1px solid var(--t-bd-cccccc, #ccc)",borderRadius:6}}/>
              <button onClick={()=>{if(novoLoteChuvaNome.trim()){setChuvaLoteTab(novoLoteChuvaNome.trim());setNovoLoteChuvaNome("");}}}
                disabled={!novoLoteChuvaNome.trim()}
                style={{padding:"6px 12px",background:"none",border:"1px dashed #0288D1",color:"var(--t-fg-0288d1, #0288D1)",borderRadius:6,fontSize:11,cursor:"pointer",opacity:novoLoteChuvaNome.trim()?1:0.5}}>+ Lote</button>
            </div>

            <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fit,minmax(160px,1fr))",gap:12,marginBottom:14}}>
              <div style={{background:"var(--t-bg-ffffff, #fff)",borderRadius:10,padding:14,boxShadow:"0 1px 4px rgba(0,0,0,0.08)"}}>
                <div style={{fontSize:11,color:"var(--t-fg-888888, #888)"}}>Total acumulado ({chuvaLoteTab})</div>
                <div style={{fontSize:18,fontWeight:800,color:"var(--t-fg-0288d1, #0288D1)"}}>{fmtN(totalLote,1)} mm</div>
              </div>
              <div style={{background:"var(--t-bg-ffffff, #fff)",borderRadius:10,padding:14,boxShadow:"0 1px 4px rgba(0,0,0,0.08)"}}>
                <div style={{fontSize:11,color:"var(--t-fg-888888, #888)"}}>Dias com chuva registrada</div>
                <div style={{fontSize:18,fontWeight:800,color:"var(--t-fg-0288d1, #0288D1)"}}>{recsLote.length}</div>
              </div>
              <div style={{background:"var(--t-bg-ffffff, #fff)",borderRadius:10,padding:14,boxShadow:"0 1px 4px rgba(0,0,0,0.08)"}}>
                <div style={{fontSize:11,color:"var(--t-fg-888888, #888)"}}>Maior chuva em um dia</div>
                <div style={{fontSize:18,fontWeight:800,color:"var(--t-fg-0288d1, #0288D1)"}}>{fmtN(maiorChuva,1)} mm</div>
              </div>
            </div>

            {diasOrdenados.length>0 && (
              <div style={{background:"var(--t-bg-ffffff, #fff)",borderRadius:10,padding:"14px 18px",boxShadow:"0 1px 4px rgba(0,0,0,0.08)",marginBottom:16}}>
                <div style={{fontWeight:700,fontSize:13,color:"var(--t-fg-0277bd, #0277bd)",marginBottom:12}}>Chuva por dia — {chuvaLoteTab}</div>
                <div className="chuva-barras" style={{display:"flex",gap:5,alignItems:"flex-end",overflowX:"auto",paddingBottom:4}}>
                  {diasOrdenados.map(r=>{
                    const altura = Math.max(4, Math.round((r.mm||0)/maxMmDia*110));
                    return (
                      <div key={r.id} title={`${r.data}: ${fmtN(r.mm,1)} mm`}
                        style={{display:"flex",flexDirection:"column",alignItems:"center",flex:"0 0 auto",width:28}}>
                        <div style={{fontSize:9,color:"var(--t-fg-0277bd, #0277bd)",fontWeight:700,marginBottom:3,height:12}}>{r.mm ? fmtN(r.mm,0) : ""}</div>
                        <div style={{width:16,height:altura,background:"linear-gradient(180deg,#4fc3f7,#0288D1)",borderRadius:"3px 3px 0 0"}}/>
                        <div style={{fontSize:8,color:"var(--t-fg-999999, #999)",marginTop:4,whiteSpace:"nowrap"}}>{(r.data||"").slice(0,5)}</div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            <div style={{display:"flex",gap:8,marginBottom:14}}>
              <button onClick={()=>{setAddingChuva(a=>!a);setChuvaSubmitError("");}}
                style={{padding:"6px 14px",background:"none",border:"1px dashed #0288D1",color:"var(--t-fg-0288d1, #0288D1)",borderRadius:6,fontSize:11,cursor:"pointer"}}>+ Registro de chuva</button>
            </div>

            <div style={{background:"var(--t-bg-ffffff, #fff)",borderRadius:10,overflow:"hidden",boxShadow:"0 1px 4px rgba(0,0,0,0.07)",marginBottom:16}}>
              <div style={{overflowX:"auto"}}>
              <table style={{width:"100%",borderCollapse:"collapse",fontSize:12}}>
                <thead>
                  <tr style={{background:"var(--t-bg-e1f5fe, #e1f5fe)"}}>
                    {["Data","Mm","Obs",""].map(h=>(
                      <th key={h} style={{padding:"7px 9px",textAlign:h==="Mm"?"right":h===""?"center":"left",color:"var(--t-fg-0277bd, #0277bd)",fontSize:10,letterSpacing:1,textTransform:"uppercase",borderBottom:"1px solid #0002",whiteSpace:"nowrap"}}>{h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {diasOrdenados.map((r,i)=>(
                    <tr key={r.id} style={{background:i%2===0?"var(--t-bg-ffffff, #fff)":"var(--t-bg-fafafa, #fafafa)"}}>
                      <td style={{padding:"6px 9px",color:"var(--t-fg-888888, #888)",fontSize:11}}><RecEditCell recKey={"chuva|"+r.id} field="data" value={r.data} onCommit={val=>updateRecordField(setChuvaRecords,r.id,"data",val)}/></td>
                      <td style={{padding:"6px 9px",textAlign:"right"}}><RecEditCell recKey={"chuva|"+r.id} field="mm" type="number" align="right" value={fmtN(r.mm,1)} onCommit={val=>updateRecordField(setChuvaRecords,r.id,"mm",val,true)}/></td>
                      <td style={{padding:"6px 9px",color:"var(--t-fg-aaaaaa, #aaa)",fontSize:11}}><RecEditCell recKey={"chuva|"+r.id} field="obs" value={r.obs} onCommit={val=>updateRecordField(setChuvaRecords,r.id,"obs",val)}/></td>
                      <td style={{padding:"6px 4px",textAlign:"center"}}>
                        <button onClick={()=>{if(window.confirm("Remover registro de chuva?"))deleteRecord(setChuvaRecords,r.id);}} style={{background:"none",border:"none",cursor:"pointer",color:"#e57373",fontSize:14}}>✕</button>
                      </td>
                    </tr>
                  ))}
                  {addingChuva && (
                    <tr style={{background:"var(--t-bg-fffde7, #fffde7)"}}>
                      <td style={{padding:"5px 6px"}}><input placeholder="dd/mm/aaaa" value={newChuva.data} onChange={e=>setNewChuva(p=>({...p,data:e.target.value}))} style={{width:"100%",padding:"3px 5px",fontSize:11,border:"1px solid var(--t-bd-cccccc, #ccc)",borderRadius:3}}/></td>
                      <td style={{padding:"5px 6px"}}><input placeholder="Mm" type="number" step="any" value={newChuva.mm} onChange={e=>setNewChuva(p=>({...p,mm:e.target.value}))} style={{width:"100%",padding:"3px 5px",fontSize:11,border:"1px solid var(--t-bd-cccccc, #ccc)",borderRadius:3,textAlign:"right"}}/></td>
                      <td style={{padding:"5px 6px"}}><input placeholder="Obs" value={newChuva.obs} onChange={e=>setNewChuva(p=>({...p,obs:e.target.value}))} style={{width:"100%",padding:"3px 5px",fontSize:11,border:"1px solid var(--t-bd-cccccc, #ccc)",borderRadius:3}}/></td>
                      <td style={{padding:"5px 6px"}}>
                        <button onClick={submitChuva} style={{background:"#0288D1",color:"#fff",border:"none",borderRadius:4,padding:"3px 8px",cursor:"pointer",fontSize:12,marginRight:3}}>✓</button>
                        <button onClick={()=>{setAddingChuva(false);setChuvaSubmitError("");}} style={{background:"var(--t-bg-eeeeee, #eee)",border:"none",borderRadius:4,padding:"3px 6px",cursor:"pointer",fontSize:12}}>✕</button>
                      </td>
                    </tr>
                  )}
                  {addingChuva && chuvaSubmitError && (
                    <tr style={{background:"var(--t-bg-fffde7, #fffde7)"}}><td colSpan={4} style={{padding:"2px 9px 8px",color:"var(--t-fg-c62828, #c62828)",fontSize:11,fontWeight:600}}>⚠ {chuvaSubmitError}</td></tr>
                  )}
                  {recsLote.length===0 && !addingChuva && (
                    <tr><td colSpan={4} style={{padding:"20px",textAlign:"center",color:"var(--t-fg-bbbbbb, #bbb)",fontSize:12}}>Nenhuma chuva registrada para {chuvaLoteTab} nesta safra.</td></tr>
                  )}
                </tbody>
              </table>
              </div>
            </div>

            {mesesList.length>0 && (
              <div style={{background:"var(--t-bg-ffffff, #fff)",borderRadius:10,padding:"14px 18px",boxShadow:"0 1px 4px rgba(0,0,0,0.08)"}}>
                <div style={{fontWeight:700,fontSize:13,color:"var(--t-fg-0277bd, #0277bd)",marginBottom:10}}>Resumo mensal — {chuvaLoteTab}</div>
                <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fill,minmax(90px,1fr))",gap:8}}>
                  {mesesList.map(m=>(
                    <div key={m.mes} style={{background:"var(--t-bg-e1f5fe, #e1f5fe)",borderRadius:8,padding:"8px 10px",textAlign:"center"}}>
                      <div style={{fontSize:10,color:"var(--t-fg-0277bd, #0277bd)"}}>{m.mes}</div>
                      <div style={{fontSize:14,fontWeight:800,color:"var(--t-fg-01579b, #01579b)"}}>{fmtN(m.total,1)}</div>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {analiseLua && (
              <div data-chuva-lua style={{background:"var(--t-bg-ffffff, #fff)",borderRadius:10,padding:"14px 18px",boxShadow:"0 1px 4px rgba(0,0,0,0.08)",marginTop:16}}>
                <div style={{display:"flex",justifyContent:"space-between",alignItems:"flex-start",gap:10,flexWrap:"wrap",marginBottom:4}}>
                  <div>
                    <div style={{fontWeight:700,fontSize:13,color:"var(--t-fg-0277bd, #0277bd)"}}>🌙 Chuva por fase da lua</div>
                    <div style={{fontSize:11,color:"var(--t-fg-888888, #888)",marginTop:2}}>
                      {brDia(analiseLua.inicio)} a {brDia(analiseLua.fim)} · média dos {analiseLua.lotes.length} lotes ({analiseLua.lotes.join(", ")}) · total {fmtN(analiseLua.total,1)} mm
                    </div>
                  </div>
                  <button data-exportar-chuva-lua onClick={()=>exportarChuvaPorLuaXlsx(analiseLua, chuvaSafraSel, prevValida ? localFazenda : null)}
                    style={{padding:"7px 14px",background:"var(--t-bg-1a5c2e, #1A5C2E)",color:"#fff",border:"none",borderRadius:6,fontSize:12,cursor:"pointer",fontWeight:600}}>⬇ Exportar Excel</button>
                </div>
                <div style={{fontSize:10,color:"var(--t-fg-aaaaaa, #aaa)",marginBottom:12}}>Cada fase vale do dia em que começa até a véspera da próxima (horário de Brasília). Dia sem lançamento num lote conta 0 mm nele.</div>

                <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fit,minmax(130px,1fr))",gap:8,marginBottom:14}}>
                  {analiseLua.porFase.map(f=>(
                    <div key={f.fase} data-fase-total={f.fase} style={{border:`1px solid ${corFase(f.fase)}33`,borderRadius:8,padding:"8px 10px"}}>
                      <div style={{fontSize:11,fontWeight:700,color:corFase(f.fase)}}>{ICONE_FASE_LUA[f.fase]} {f.fase}</div>
                      <div style={{fontSize:17,fontWeight:800,color:"var(--t-fg-01579b, #01579b)",fontVariantNumeric:"tabular-nums"}}>{fmtN(f.media,1)} mm</div>
                      <div style={{fontSize:10,color:"var(--t-fg-888888, #888)"}}>{Math.round(f.pct*100)}% da chuva · {f.semanas} semana{f.semanas===1?"":"s"}</div>
                      {f.previsto!=null && <div style={{fontSize:10,color:"var(--t-fg-e65100, #E65100)"}}>previsto {fmtN(f.previsto,1)} mm</div>}
                    </div>
                  ))}
                </div>

                <div style={{overflowX:"auto"}}>
                  <table data-chuva-lua-semanas style={{width:"100%",borderCollapse:"collapse",fontSize:12,fontVariantNumeric:"tabular-nums"}}>
                    <thead>
                      <tr style={{background:"var(--t-bg-e1f5fe, #e1f5fe)"}}>
                        {["Lua","Período","Dias c/ chuva","Datas das chuvas","Choveu (mm)", ...(prevValida?["Previsto (mm)","Diferença"]:[]), ""].map((h,i)=>(
                          <th key={i} style={{padding:"6px 8px",textAlign:i>=2&&i!==3&&h?"right":"left",color:"var(--t-fg-0277bd, #0277bd)",fontSize:10,letterSpacing:0.5,textTransform:"uppercase",whiteSpace:"nowrap"}}>{h}</th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {analiseLua.semanas.map((s,i)=>{
                        const d = s.previsto!=null ? s.media - s.previsto : null;
                        return (
                          <tr key={i} style={{borderTop:"1px solid var(--t-bd-eeeeee, #eee)"}}>
                            <td style={{padding:"5px 8px",fontWeight:700,color:corFase(s.fase),whiteSpace:"nowrap"}}>{ICONE_FASE_LUA[s.fase]} {s.fase}</td>
                            <td style={{padding:"5px 8px",color:"var(--t-fg-666666, #666)",whiteSpace:"nowrap"}}>{brDia(s.ini).slice(0,5)} a {brDia(s.fim).slice(0,5)}</td>
                            <td style={{padding:"5px 8px",textAlign:"right",color:"var(--t-fg-666666, #666)"}}>{s.diasChuva}</td>
                            <td data-datas-chuva style={{padding:"5px 8px",color:"var(--t-fg-555555, #555)",fontSize:11,minWidth:150}}>{s.datasChuva || <span style={{color:"var(--t-fg-cccccc, #ccc)"}}>—</span>}</td>
                            <td style={{padding:"5px 8px",textAlign:"right",fontWeight:700,color:"var(--t-fg-01579b, #01579b)"}}>{fmtN(s.media,1)}</td>
                            {prevValida && <td style={{padding:"5px 8px",textAlign:"right",color:"var(--t-fg-e65100, #E65100)"}}>{s.previsto==null?"—":fmtN(s.previsto,1)}</td>}
                            {prevValida && <td style={{padding:"5px 8px",textAlign:"right",color:d==null?"var(--t-fg-aaaaaa, #aaa)":d>=0?"var(--t-fg-2e7d32, #2e7d32)":"var(--t-fg-c62828, #c62828)"}}>{d==null?"—":(d>0?"+":"")+fmtN(d,1)}</td>}
                            <td style={{padding:"5px 8px",minWidth:110}}>
                              <div style={{height:7,width:`${Math.round(s.media/maxSemanaLua*100)}%`,background:corFase(s.fase),borderRadius:4,opacity:0.8}}/>
                              {s.previsto!=null && <div style={{height:4,marginTop:2,width:`${Math.round(s.previsto/maxSemanaLua*100)}%`,background:"#FFB74D",borderRadius:4}}/>}
                            </td>
                          </tr>
                        );
                      })}
                      <tr style={{borderTop:"2px solid var(--t-bd-b3e5fc, #b3e5fc)",fontWeight:800}}>
                        <td style={{padding:"6px 8px"}}>Total</td><td/>
                        <td style={{padding:"6px 8px",textAlign:"right"}}>{analiseLua.semanas.reduce((a,s)=>a+s.diasChuva,0)}</td><td/>
                        <td style={{padding:"6px 8px",textAlign:"right",color:"var(--t-fg-01579b, #01579b)"}}>{fmtN(analiseLua.total,1)}</td>
                        {prevValida && <td style={{padding:"6px 8px",textAlign:"right",color:"var(--t-fg-e65100, #E65100)"}}>{fmtN(analiseLua.totalPrevisto,1)}</td>}
                        {prevValida && <td style={{padding:"6px 8px",textAlign:"right"}}>{(analiseLua.total-analiseLua.totalPrevisto>0?"+":"")+fmtN(analiseLua.total-analiseLua.totalPrevisto,1)}</td>}
                        <td/>
                      </tr>
                    </tbody>
                  </table>
                </div>

                <div data-previsao-chuva style={{marginTop:14,paddingTop:12,borderTop:"1px dashed var(--t-bd-dddddd, #ddd)"}}>
                  <div style={{fontSize:12,fontWeight:700,color:"var(--t-fg-e65100, #E65100)",marginBottom:6}}>🌦️ Comparar com a previsão do tempo</div>
                  {localFazenda ? (
                    <div style={{display:"flex",gap:8,alignItems:"center",flexWrap:"wrap"}}>
                      <span style={{fontSize:11,color:"var(--t-fg-666666, #666)"}}>📍 Fazenda em {localFazenda.lat.toFixed(4)}, {localFazenda.lon.toFixed(4)}</span>
                      <button data-buscar-previsao onClick={buscarPrevisao} disabled={previsaoChuva.carregando}
                        style={{padding:"6px 12px",background:"#E65100",color:"#fff",border:"none",borderRadius:6,fontSize:11,cursor:"pointer",opacity:previsaoChuva.carregando?0.6:1}}>
                        {previsaoChuva.carregando ? "Buscando…" : prevValida ? "↻ Buscar de novo" : "Buscar previsão"}</button>
                      <button onClick={()=>{setLocalFazenda(null);setPrevisaoChuva({chave:"",dados:null,erro:"",carregando:false});}}
                        style={{padding:"6px 10px",background:"none",border:"1px solid var(--t-bd-dddddd, #ddd)",color:"var(--t-fg-888888, #888)",borderRadius:6,fontSize:11,cursor:"pointer"}}>Trocar local</button>
                    </div>
                  ) : (
                    <div style={{display:"flex",gap:8,alignItems:"center",flexWrap:"wrap"}}>
                      <button onClick={usarLocalAtual}
                        style={{padding:"6px 12px",background:"var(--t-bg-ffffff, #fff)",border:"1px solid #E65100",color:"var(--t-fg-e65100, #E65100)",borderRadius:6,fontSize:11,cursor:"pointer"}}>📍 Usar minha localização (estando na fazenda)</button>
                      <span style={{fontSize:11,color:"var(--t-fg-aaaaaa, #aaa)"}}>ou</span>
                      <input data-coordenadas placeholder="Coordenadas do Google Maps (ex: -17.79, -50.92)" value={coordTexto} onChange={e=>setCoordTexto(e.target.value)}
                        style={{flex:"1 1 220px",padding:"6px 10px",fontSize:11,border:"1px solid var(--t-bd-cccccc, #ccc)",borderRadius:6}}/>
                      <button onClick={()=>{const c=lerCoordenadas(coordTexto); if(c){setLocalFazenda(c);setCoordTexto("");setPrevisaoChuva({chave:"",dados:null,erro:"",carregando:false});} else setPrevisaoChuva(p=>({...p,erro:"Não entendi as coordenadas. Cole no formato -17.79, -50.92."}));}}
                        disabled={!coordTexto.trim()}
                        style={{padding:"6px 12px",background:"#E65100",color:"#fff",border:"none",borderRadius:6,fontSize:11,cursor:"pointer",opacity:coordTexto.trim()?1:0.5}}>Salvar local</button>
                    </div>
                  )}
                  {previsaoChuva.erro && <div style={{fontSize:11,color:"var(--t-fg-c62828, #c62828)",marginTop:6}}>⚠ {previsaoChuva.erro}</div>}
                  <div style={{fontSize:10,color:"var(--t-fg-aaaaaa, #aaa)",marginTop:6}}>A previsão vem do Open-Meteo, serviço aberto que guarda as previsões passadas (o YR.no não guarda): é a chuva que o modelo previa para cada dia, no ponto da fazenda. O local fica salvo neste aparelho.</div>
                </div>
              </div>
            )}
          </div>
        );
      })()}

      {/* ══════════════════════════════════════════════════════
          ESTOQUE DE PEÇAS
      ══════════════════════════════════════════════════════ */}
      {appView==="pecas" && (()=>{
        const busca = pecaBusca.trim().toLowerCase();
        const pecasFiltradas = pecasRecords.filter(r => !busca ||
          (r.nome||"").toLowerCase().includes(busca) ||
          (r.codigo||"").toLowerCase().includes(busca) ||
          (r.localizacao||"").toLowerCase().includes(busca)
        ).sort((a,b)=>(a.nome||"").localeCompare(b.nome||""));

        return (
          <div style={{padding:"16px"}}>
            <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fit,minmax(160px,1fr))",gap:12,marginBottom:14}}>
              <div style={{background:"var(--t-bg-ffffff, #fff)",borderRadius:10,padding:14,boxShadow:"0 1px 4px rgba(0,0,0,0.08)"}}>
                <div style={{fontSize:11,color:"var(--t-fg-888888, #888)"}}>Peças cadastradas</div>
                <div style={{fontSize:18,fontWeight:800,color:"var(--t-fg-5d4037, #5d4037)"}}>{pecasRecords.length}</div>
              </div>
              <div style={{background:"var(--t-bg-ffffff, #fff)",borderRadius:10,padding:14,boxShadow:"0 1px 4px rgba(0,0,0,0.08)"}}>
                <div style={{fontSize:11,color:"var(--t-fg-888888, #888)"}}>Quantidade total</div>
                <div style={{fontSize:18,fontWeight:800,color:"var(--t-fg-5d4037, #5d4037)"}}>{fmtN(pecasRecords.reduce((s,r)=>s+(r.quantidade||0),0),0)}</div>
              </div>
            </div>

            <div style={{background:"var(--t-bg-efebe9, #efebe9)",borderRadius:10,padding:"12px 16px",marginBottom:14,display:"flex",gap:10,alignItems:"center",flexWrap:"wrap",justifyContent:"space-between"}}>
              <div style={{fontSize:12,color:"var(--t-fg-5d4037, #5d4037)"}}>
                📱 Peça de campo pode dar baixa direto pelo celular, sem entrar no GC Agro inteiro.
              </div>
              <a href="./estoque.html" target="_blank" rel="noopener"
                style={{padding:"8px 16px",background:"#5d4037",color:"#fff",borderRadius:6,fontSize:12,fontWeight:700,textDecoration:"none",whiteSpace:"nowrap"}}>
                🔗 Abrir tela de baixa (funcionários)
              </a>
            </div>

            <div style={{display:"flex",gap:8,marginBottom:14,flexWrap:"wrap",alignItems:"center"}}>
              <input placeholder="🔎 Buscar por nome, número ou localização..." value={pecaBusca} onChange={e=>setPecaBusca(e.target.value)}
                style={{flex:"1 1 260px",padding:"8px 12px",fontSize:12,border:"1px solid var(--t-bd-cccccc, #ccc)",borderRadius:6}}/>
              <button onClick={()=>{setAddingPeca(a=>!a);setPecaSubmitError("");}}
                style={{padding:"6px 14px",background:"none",border:"1px dashed #5d4037",color:"var(--t-fg-5d4037, #5d4037)",borderRadius:6,fontSize:11,cursor:"pointer"}}>+ Nova peça</button>
            </div>

            <div style={{background:"var(--t-bg-ffffff, #fff)",borderRadius:10,overflow:"hidden",boxShadow:"0 1px 4px rgba(0,0,0,0.07)",marginBottom:16}}>
              <div style={{overflowX:"auto"}}>
              <table style={{width:"100%",borderCollapse:"collapse",fontSize:12}}>
                <thead>
                  <tr style={{background:"var(--t-bg-efebe9, #efebe9)"}}>
                    {["Número","Nome da Peça","Localização","Qtd.","Obs",""].map(h=>(
                      <th key={h} style={{padding:"7px 9px",textAlign:h==="Qtd."?"right":h===""?"center":"left",color:"var(--t-fg-5d4037, #5d4037)",fontSize:10,letterSpacing:1,textTransform:"uppercase",borderBottom:"1px solid #0002",whiteSpace:"nowrap"}}>{h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {pecasFiltradas.map((r,i)=>(
                    <tr key={r.id} style={{background:i%2===0?"var(--t-bg-ffffff, #fff)":"var(--t-bg-fafafa, #fafafa)"}}>
                      <td style={{padding:"6px 9px",color:"var(--t-fg-888888, #888)",fontSize:11}}><RecEditCell recKey={"peca|"+r.id} field="codigo" value={r.codigo} onCommit={val=>updateRecordField(setPecasRecords,r.id,"codigo",val)}/></td>
                      <td style={{padding:"6px 9px",fontWeight:600}}><RecEditCell recKey={"peca|"+r.id} field="nome" value={r.nome} onCommit={val=>updateRecordField(setPecasRecords,r.id,"nome",val)}/></td>
                      <td style={{padding:"6px 9px",color:"var(--t-fg-888888, #888)"}}><RecEditCell recKey={"peca|"+r.id} field="localizacao" value={r.localizacao} onCommit={val=>updateRecordField(setPecasRecords,r.id,"localizacao",val)}/></td>
                      <td style={{padding:"6px 9px",textAlign:"right"}}><RecEditCell recKey={"peca|"+r.id} field="quantidade" type="number" align="right" value={fmtN(r.quantidade,0)} onCommit={val=>updateRecordField(setPecasRecords,r.id,"quantidade",val,true)}/></td>
                      <td style={{padding:"6px 9px",color:"var(--t-fg-aaaaaa, #aaa)",fontSize:11}}><RecEditCell recKey={"peca|"+r.id} field="obs" value={r.obs} onCommit={val=>updateRecordField(setPecasRecords,r.id,"obs",val)}/></td>
                      <td style={{padding:"6px 4px",textAlign:"center"}}>
                        <button onClick={()=>{if(window.confirm("Remover esta peça do estoque?"))deleteRecord(setPecasRecords,r.id);}} style={{background:"none",border:"none",cursor:"pointer",color:"#e57373",fontSize:14}}>✕</button>
                      </td>
                    </tr>
                  ))}
                  {addingPeca && (
                    <tr style={{background:"var(--t-bg-fffde7, #fffde7)"}}>
                      <td style={{padding:"5px 6px"}}><input placeholder="Número" value={newPeca.codigo} onChange={e=>setNewPeca(p=>({...p,codigo:e.target.value}))} style={{width:"100%",padding:"3px 5px",fontSize:11,border:"1px solid var(--t-bd-cccccc, #ccc)",borderRadius:3}}/></td>
                      <td style={{padding:"5px 6px"}}><input placeholder="Nome da peça" value={newPeca.nome} onChange={e=>setNewPeca(p=>({...p,nome:e.target.value}))} style={{width:"100%",padding:"3px 5px",fontSize:11,border:"1px solid var(--t-bd-cccccc, #ccc)",borderRadius:3}}/></td>
                      <td style={{padding:"5px 6px"}}><input placeholder="Ex: Prateleira A3" value={newPeca.localizacao} onChange={e=>setNewPeca(p=>({...p,localizacao:e.target.value}))} style={{width:"100%",padding:"3px 5px",fontSize:11,border:"1px solid var(--t-bd-cccccc, #ccc)",borderRadius:3}}/></td>
                      <td style={{padding:"5px 6px"}}><input placeholder="Qtd." type="number" step="any" value={newPeca.quantidade} onChange={e=>setNewPeca(p=>({...p,quantidade:e.target.value}))} style={{width:"100%",padding:"3px 5px",fontSize:11,border:"1px solid var(--t-bd-cccccc, #ccc)",borderRadius:3,textAlign:"right"}}/></td>
                      <td style={{padding:"5px 6px"}}><input placeholder="Obs" value={newPeca.obs} onChange={e=>setNewPeca(p=>({...p,obs:e.target.value}))} style={{width:"100%",padding:"3px 5px",fontSize:11,border:"1px solid var(--t-bd-cccccc, #ccc)",borderRadius:3}}/></td>
                      <td style={{padding:"5px 6px"}}>
                        <button onClick={submitPeca} style={{background:"#5d4037",color:"#fff",border:"none",borderRadius:4,padding:"3px 8px",cursor:"pointer",fontSize:12,marginRight:3}}>✓</button>
                        <button onClick={()=>{setAddingPeca(false);setPecaSubmitError("");}} style={{background:"var(--t-bg-eeeeee, #eee)",border:"none",borderRadius:4,padding:"3px 6px",cursor:"pointer",fontSize:12}}>✕</button>
                      </td>
                    </tr>
                  )}
                  {addingPeca && pecaSubmitError && (
                    <tr style={{background:"var(--t-bg-fffde7, #fffde7)"}}><td colSpan={6} style={{padding:"2px 9px 8px",color:"var(--t-fg-c62828, #c62828)",fontSize:11,fontWeight:600}}>⚠ {pecaSubmitError}</td></tr>
                  )}
                  {pecasFiltradas.length===0 && !addingPeca && (
                    <tr><td colSpan={6} style={{padding:"20px",textAlign:"center",color:"var(--t-fg-bbbbbb, #bbb)",fontSize:12}}>{busca ? "Nenhuma peça encontrada." : "Nenhuma peça cadastrada."}</td></tr>
                  )}
                </tbody>
              </table>
              </div>
            </div>

            <div style={{fontSize:13,fontWeight:700,color:"var(--t-fg-5d4037, #5d4037)",marginBottom:10}}>📋 Histórico de baixas</div>
            <div style={{background:"var(--t-bg-ffffff, #fff)",borderRadius:10,overflow:"hidden",boxShadow:"0 1px 4px rgba(0,0,0,0.07)"}}>
              <div style={{overflowX:"auto"}}>
              <table style={{width:"100%",borderCollapse:"collapse",fontSize:12}}>
                <thead>
                  <tr style={{background:"var(--t-bg-efebe9, #efebe9)"}}>
                    {["Data/hora","Número","Peça","Localização","Qtd. baixada","Restante","Obs"].map(h=>(
                      <th key={h} style={{padding:"7px 9px",textAlign:h.startsWith("Qtd")||h==="Restante"?"right":"left",color:"var(--t-fg-5d4037, #5d4037)",fontSize:10,letterSpacing:1,textTransform:"uppercase",borderBottom:"1px solid #0002",whiteSpace:"nowrap"}}>{h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {pecasHistorico.slice(0,50).map(h=>(
                    <tr key={h.key} style={{background:"var(--t-bg-ffffff, #fff)"}}>
                      <td style={{padding:"6px 9px",color:"var(--t-fg-888888, #888)",fontSize:11,whiteSpace:"nowrap"}}>{h.data ? new Date(h.data).toLocaleString("pt-BR") : "—"}</td>
                      <td style={{padding:"6px 9px",color:"var(--t-fg-888888, #888)",fontSize:11}}>{h.codigo||"—"}</td>
                      <td style={{padding:"6px 9px",fontWeight:600}}>{h.nome}</td>
                      <td style={{padding:"6px 9px",color:"var(--t-fg-888888, #888)"}}>{h.localizacao||"—"}</td>
                      <td style={{padding:"6px 9px",textAlign:"right",color:"var(--t-fg-c62828, #c62828)",fontWeight:700}}>-{fmtN(h.quantidadeBaixada,0)}</td>
                      <td style={{padding:"6px 9px",textAlign:"right",color:"var(--t-fg-888888, #888)"}}>{fmtN(h.quantidadeDepois,0)}</td>
                      <td style={{padding:"6px 9px",color:"var(--t-fg-aaaaaa, #aaa)",fontSize:11}}>{h.obs||""}</td>
                    </tr>
                  ))}
                  {pecasHistorico.length===0 && (
                    <tr><td colSpan={7} style={{padding:"20px",textAlign:"center",color:"var(--t-fg-bbbbbb, #bbb)",fontSize:12}}>Nenhuma baixa registrada ainda.</td></tr>
                  )}
                </tbody>
              </table>
              </div>
            </div>
          </div>
        );
      })()}

      {/* ══════════════════════════════════════════════════════
          ESTOQUE DE INSUMOS (defensivos, adubos, foliares, sementes)
      ══════════════════════════════════════════════════════ */}
      {appView==="insumos" && (()=>{
        const busca = insumoEstoqueBusca.trim().toLowerCase();
        const itensFiltrados = insumosEstoqueRecords.filter(r =>
          (insumoEstoqueCatFiltro==="Todas" || r.categoria===insumoEstoqueCatFiltro) &&
          (!busca || (r.nome||"").toLowerCase().includes(busca))
        ).sort((a,b)=>(a.categoria||"").localeCompare(b.categoria||"") || (a.nome||"").localeCompare(b.nome||""));

        const totaisPorCategoria = GRUPOS_ESTOQUE_INSUMOS.map(cat => {
          const recs = insumosEstoqueRecords.filter(r=>r.categoria===cat);
          return { categoria: cat, count: recs.length, valor: recs.reduce((s,r)=>s+(r.quantidade||0)*(r.custoMedio||0),0) };
        });
        const valorTotalEstoque = insumosEstoqueRecords.reduce((s,r)=>s+(r.quantidade||0)*(r.custoMedio||0),0);

        const SUBTABS_INSUMOS = [
          ["estoque","Estoque"], ["areas","Áreas"], ["safras","Safras"],
          ["notas","Notas Fiscais"], ["aplicacoes","Aplicações"], ["custos","Custos"],
        ];
        const cardSt = {background:"var(--t-bg-ffffff, #fff)",borderRadius:6,padding:14,boxShadow:"0 1px 4px rgba(0,0,0,0.08)"};
        const lblSt = {fontSize:11,color:"var(--t-fg-888888, #888)",textTransform:"uppercase",letterSpacing:1};
        const inpSt = {width:"100%",padding:"8px 10px",fontSize:12,border:"1px solid var(--t-bd-cccccc, #ccc)",borderRadius:6,marginTop:4,boxSizing:"border-box"};
        const formCardSt = {background:"var(--t-bg-ffffff, #fff)",borderRadius:6,padding:20,marginBottom:20,boxShadow:"0 1px 4px rgba(0,0,0,0.08)"};

        return (
          <div style={{padding:"16px"}}>
            <div style={{display:"flex",gap:6,marginBottom:16,flexWrap:"wrap"}}>
              {SUBTABS_INSUMOS.map(([id,label])=>(
                <button key={id} onClick={()=>setInsumoSubTab(id)}
                  style={{padding:"8px 16px",background:insumoSubTab===id?"#334155":"var(--t-bg-ffffff, #fff)",border:`1px solid ${insumoSubTab===id?"#334155":"var(--t-bd-dddddd, #ddd)"}`,borderRadius:4,color:insumoSubTab===id?"#fff":"var(--t-fg-555555, #555)",fontSize:12,fontWeight:insumoSubTab===id?700:400,cursor:"pointer"}}>{label}</button>
              ))}
            </div>

            {/* ══ ESTOQUE ══ */}
            {insumoSubTab==="estoque" && (<>
            <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fit,minmax(140px,1fr))",gap:12,marginBottom:14}}>
              {totaisPorCategoria.map(t=>(
                <div key={t.categoria} onClick={()=>setInsumoEstoqueCatFiltro(t.categoria)}
                  style={{...cardSt,cursor:"pointer",border:insumoEstoqueCatFiltro===t.categoria?`2px solid ${COR_GRUPO_ESTOQUE[t.categoria]}`:"2px solid transparent"}}>
                  <div style={{fontSize:11,color:"var(--t-fg-888888, #888)"}}>{t.categoria}</div>
                  <div style={{fontSize:18,fontWeight:800,color:tc(COR_GRUPO_ESTOQUE[t.categoria],"fg")}}>{t.count}</div>
                  <div style={{fontSize:11,color:"var(--t-fg-888888, #888)",marginTop:2}}>{t.valor?fmt(t.valor):"—"}</div>
                </div>
              ))}
              <div style={{...cardSt,background:"#334155"}}>
                <div style={{fontSize:11,color:"#cbd5e1"}}>Valor total do estoque</div>
                <div style={{fontSize:18,fontWeight:800,color:"#fff"}}>{fmt(valorTotalEstoque)}</div>
              </div>
            </div>

            <div style={{display:"flex",gap:6,marginBottom:14,flexWrap:"wrap"}}>
              {["Todas",...GRUPOS_ESTOQUE_INSUMOS].map(cat=>(
                <button key={cat} onClick={()=>setInsumoEstoqueCatFiltro(cat)}
                  style={{padding:"6px 14px",background:insumoEstoqueCatFiltro===cat?"#334155":"var(--t-bg-ffffff, #fff)",
                    border:`1px solid ${insumoEstoqueCatFiltro===cat?"#334155":"var(--t-bd-cccccc, #ccc)"}`,borderRadius:4,
                    color:insumoEstoqueCatFiltro===cat?"#fff":"var(--t-fg-444444, #444)",fontSize:12,cursor:"pointer",fontWeight:insumoEstoqueCatFiltro===cat?700:400}}>{cat}</button>
              ))}
            </div>

            <div style={{display:"flex",gap:8,marginBottom:14,flexWrap:"wrap",alignItems:"center"}}>
              <input placeholder="Buscar por nome..." value={insumoEstoqueBusca} onChange={e=>setInsumoEstoqueBusca(e.target.value)}
                style={{flex:"1 1 260px",padding:"8px 12px",fontSize:12,border:"1px solid var(--t-bd-cccccc, #ccc)",borderRadius:6}}/>
              <button onClick={()=>{setAddingInsumoEstoque(a=>!a);setInsumoEstoqueSubmitError("");}}
                style={{padding:"6px 14px",background:"none",border:"1px dashed #334155",color:"var(--t-fg-334155, #334155)",borderRadius:6,fontSize:11,cursor:"pointer"}}>+ Novo item</button>
              <button onClick={()=>{setAddingMovimentacao(a=>!a);setMovimentacaoSubmitError("");}}
                style={{padding:"6px 14px",background:"none",border:"1px dashed #334155",color:"var(--t-fg-334155, #334155)",borderRadius:6,fontSize:11,cursor:"pointer"}}>Ajuste manual</button>
              <button onClick={()=>{setShowImportInsumoEstoque(true);setImportInsumoPreview(null);setImportInsumoErro("");setImportInsumoSubstituir(false);}}
                style={{padding:"6px 14px",background:"var(--t-bg-e3f2fd, #e3f2fd)",border:"none",color:"var(--t-fg-1565c0, #1565C0)",borderRadius:6,fontSize:11,cursor:"pointer"}}>📥 Importar planilha</button>
              <button onClick={()=>{setShowImportIA(true);setImportIAPreview(null);setImportIAErro("");}}
                style={{padding:"6px 14px",background:"var(--t-bg-e0f2f1, #e0f2f1)",border:"none",color:"var(--t-fg-00695c, #00695c)",borderRadius:6,fontSize:11,cursor:"pointer"}}>🧪 Atualizar Ing. Ativo</button>
              <button onClick={()=>{setShowImportCatalogo(true);setImportCatalogoPreview(null);setImportCatalogoErro("");}}
                title="Lista de consulta (ex: Agrofit) usada pelo botão 'Preencher I.A.' da Programação"
                style={{padding:"6px 14px",background:"var(--t-bg-ede7f6, #ede7f6)",border:"none",color:"var(--t-fg-5e35b1, #5e35b1)",borderRadius:6,fontSize:11,cursor:"pointer"}}>
                📚 Catálogo de I.A.{catalogoIA.length>0 ? ` (${catalogoIA.length.toLocaleString("pt-BR")})` : ""}
              </button>
            </div>

            {showImportInsumoEstoque && (
              <div style={{position:"fixed",inset:0,background:"rgba(0,0,0,0.4)",display:"flex",alignItems:"center",justifyContent:"center",zIndex:1000,padding:16}}>
                <div style={{background:"var(--t-bg-ffffff, #fff)",borderRadius:10,padding:20,maxWidth:640,width:"100%",maxHeight:"85vh",overflowY:"auto"}}>
                  <div style={{fontWeight:700,fontSize:14,color:"var(--t-fg-334155, #334155)",marginBottom:10}}>📥 Importar estoque de insumos (planilha)</div>
                  <div style={{fontSize:12,color:"var(--t-fg-666666, #666)",marginBottom:12}}>
                    Arquivo .xlsx, .xls ou .csv com colunas: <b>Categoria</b> (Defensivos/Adubos/Foliares/Sementes), <b>Nome</b>, <b>Ingrediente Ativo</b> (opcional), <b>Unidade</b>, <b>Quantidade</b>, <b>Valor Total</b> (opcional — calcula o custo médio por unidade), <b>Obs</b> (opcional). Cada linha vira um item novo no estoque.
                  </div>
                  {!importInsumoPreview ? (
                    <input type="file" accept=".xlsx,.xls,.csv" onChange={async e=>{
                      const file = e.target.files[0]; if (!file) return;
                      try {
                        const rows = await readSpreadsheetRows(file);
                        const registros = rows.map(row => buildInsumoEstoqueRecord(mapRowByAliases(row, ALIASES_ESTOQUE_INSUMOS))).filter(Boolean);
                        if (!registros.length) { setImportInsumoErro("⚠ Nenhuma linha reconhecida. Confira os nomes das colunas."); return; }
                        setImportInsumoPreview(registros);
                        setImportInsumoErro("");
                      } catch (err) { setImportInsumoErro("❌ Erro ao ler o arquivo: "+err.message); }
                      e.target.value = "";
                    }} style={{marginBottom:10}}/>
                  ) : (
                    <>
                      <div style={{fontSize:12,color:"var(--t-fg-334155, #334155)",marginBottom:8}}>{importInsumoPreview.length} item(ns) prontos pra importar:</div>
                      <div style={{overflowX:"auto",marginBottom:14}}>
                        <table style={{width:"100%",borderCollapse:"collapse",fontSize:11}}>
                          <thead><tr style={{background:"var(--t-bg-f5f5f5, #f5f5f5)"}}>
                            {["Categoria","Nome","Ing. Ativo","Unidade","Quantidade","Custo méd.","Obs"].map(h=>(
                              <th key={h} style={{padding:"5px 7px",textAlign:"left",color:"var(--t-fg-888888, #888)",textTransform:"uppercase",fontSize:9,whiteSpace:"nowrap"}}>{h}</th>
                            ))}
                          </tr></thead>
                          <tbody>
                            {importInsumoPreview.map((r,i)=>(
                              <tr key={r.id} style={{background:i%2===0?"var(--t-bg-ffffff, #fff)":"var(--t-bg-fafafa, #fafafa)"}}>
                                <td style={{padding:"5px 7px"}}>{r.categoria}</td>
                                <td style={{padding:"5px 7px",fontWeight:600}}>{r.nome}</td>
                                <td style={{padding:"5px 7px",color:"var(--t-fg-888888, #888)"}}>{r.ingredienteAtivo||"—"}</td>
                                <td style={{padding:"5px 7px"}}>{r.unidade}</td>
                                <td style={{padding:"5px 7px",textAlign:"right"}}>{fmtN(r.quantidade,2)}</td>
                                <td style={{padding:"5px 7px",textAlign:"right"}}>{r.custoMedio ? fmt(r.custoMedio) : "—"}</td>
                                <td style={{padding:"5px 7px",color:"var(--t-fg-888888, #888)"}}>{r.obs||"—"}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                      <label style={{display:"flex",alignItems:"center",gap:6,fontSize:12,color:"var(--t-fg-666666, #666)",marginBottom:4,cursor:"pointer"}}>
                        <input type="checkbox" checked={importInsumoSubstituir} onChange={e=>setImportInsumoSubstituir(e.target.checked)}/>
                        Substituir todo o estoque atual ({insumosEstoqueRecords.length} item(ns)) por esses — em vez de só adicionar
                      </label>
                    </>
                  )}
                  {importInsumoErro && <div style={{fontSize:12,color:"var(--t-fg-c62828, #c62828)",marginBottom:10}}>{importInsumoErro}</div>}
                  <div style={{display:"flex",justifyContent:"flex-end",gap:8}}>
                    <button onClick={()=>{setShowImportInsumoEstoque(false);setImportInsumoPreview(null);setImportInsumoErro("");setImportInsumoSubstituir(false);}}
                      style={{padding:"7px 14px",background:"var(--t-bg-eeeeee, #eee)",border:"none",borderRadius:6,fontSize:12,cursor:"pointer"}}>Cancelar</button>
                    {importInsumoPreview && (
                      <button onClick={()=>{
                        if (importInsumoSubstituir && !window.confirm(`Isso vai APAGAR os ${insumosEstoqueRecords.length} item(ns) atuais do estoque e colocar só os ${importInsumoPreview.length} importados agora. Confirma?`)) return;
                        setInsumosEstoqueRecords(rs => importInsumoSubstituir ? importInsumoPreview : [...rs, ...importInsumoPreview]);
                        setShowImportInsumoEstoque(false); setImportInsumoPreview(null); setImportInsumoErro(""); setImportInsumoSubstituir(false);
                      }} style={{padding:"7px 14px",background:"#1565C0",border:"none",borderRadius:6,color:"#fff",fontSize:12,fontWeight:700,cursor:"pointer"}}>✓ {importInsumoSubstituir?"Substituir por":"Importar"} {importInsumoPreview.length} item(ns)</button>
                    )}
                  </div>
                </div>
              </div>
            )}

            {showImportIA && (
              <div style={{position:"fixed",inset:0,background:"rgba(0,0,0,0.4)",display:"flex",alignItems:"center",justifyContent:"center",zIndex:1000,padding:16}}>
                <div style={{background:"var(--t-bg-ffffff, #fff)",borderRadius:10,padding:20,maxWidth:640,width:"100%",maxHeight:"85vh",overflowY:"auto"}}>
                  <div style={{fontWeight:700,fontSize:14,color:"var(--t-fg-334155, #334155)",marginBottom:10}}>🧪 Atualizar Ingrediente Ativo</div>
                  <div style={{fontSize:12,color:"var(--t-fg-666666, #666)",marginBottom:12}}>
                    Arquivo .xlsx, .xls ou .csv com colunas <b>Nome</b> e <b>Ingrediente Ativo</b>. Casa pelo nome com os itens já cadastrados no estoque e atualiza só o Ingrediente Ativo — quantidade, valor e o resto ficam intocados. Item sem correspondência no estoque é ignorado.
                  </div>
                  {!importIAPreview ? (
                    <input type="file" accept=".xlsx,.xls,.csv" onChange={async e=>{
                      const file = e.target.files[0]; if (!file) return;
                      try {
                        const rows = await readSpreadsheetRows(file);
                        const linhas = rows.map(row => mapRowByAliases(row, ALIASES_ESTOQUE_INSUMOS))
                          .filter(m => String(m.nome||"").trim())
                          .map(m => {
                            const nome = String(m.nome).trim();
                            const ingredienteAtivo = String(m.ingredienteAtivo||"").trim();
                            const matchIdx = insumosEstoqueRecords.findIndex(r => normalizarNome(r.nome)===normalizarNome(nome));
                            return { nome, ingredienteAtivo, matchIdx };
                          });
                        if (!linhas.length) { setImportIAErro("⚠ Nenhuma linha reconhecida. Confira os nomes das colunas (Nome, Ingrediente Ativo)."); return; }
                        setImportIAPreview(linhas);
                        setImportIAErro("");
                      } catch (err) { setImportIAErro("❌ Erro ao ler o arquivo: "+err.message); }
                      e.target.value = "";
                    }} style={{marginBottom:10}}/>
                  ) : (
                    <>
                      <div style={{fontSize:12,color:"var(--t-fg-334155, #334155)",marginBottom:8}}>
                        {importIAPreview.filter(l=>l.matchIdx>=0).length} de {importIAPreview.length} linha(s) encontraram item correspondente no estoque:
                      </div>
                      <div style={{overflowX:"auto",marginBottom:14}}>
                        <table style={{width:"100%",borderCollapse:"collapse",fontSize:11}}>
                          <thead><tr style={{background:"var(--t-bg-f5f5f5, #f5f5f5)"}}>
                            {["","Nome","Ingrediente Ativo"].map(h=>(
                              <th key={h} style={{padding:"5px 7px",textAlign:"left",color:"var(--t-fg-888888, #888)",textTransform:"uppercase",fontSize:9,whiteSpace:"nowrap"}}>{h}</th>
                            ))}
                          </tr></thead>
                          <tbody>
                            {importIAPreview.map((l,i)=>(
                              <tr key={i} style={{background:i%2===0?"var(--t-bg-ffffff, #fff)":"var(--t-bg-fafafa, #fafafa)",opacity:l.matchIdx>=0?1:0.5}}>
                                <td style={{padding:"5px 7px"}}>{l.matchIdx>=0?"✓":"⚠"}</td>
                                <td style={{padding:"5px 7px",fontWeight:600}}>{l.nome}</td>
                                <td style={{padding:"5px 7px",color:"var(--t-fg-888888, #888)"}}>{l.ingredienteAtivo||"—"}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </>
                  )}
                  {importIAErro && <div style={{fontSize:12,color:"var(--t-fg-c62828, #c62828)",marginBottom:10}}>{importIAErro}</div>}
                  <div style={{display:"flex",justifyContent:"flex-end",gap:8}}>
                    <button onClick={()=>{setShowImportIA(false);setImportIAPreview(null);setImportIAErro("");}}
                      style={{padding:"7px 14px",background:"var(--t-bg-eeeeee, #eee)",border:"none",borderRadius:6,fontSize:12,cursor:"pointer"}}>Cancelar</button>
                    {importIAPreview && (
                      <button onClick={()=>{
                        const porNome = {};
                        importIAPreview.forEach(l => { if (l.matchIdx>=0) porNome[normalizarNome(l.nome)] = l.ingredienteAtivo; });
                        setInsumosEstoqueRecords(rs => rs.map(r => {
                          const ia = porNome[normalizarNome(r.nome)];
                          return ia!=null ? {...r, ingredienteAtivo:ia} : r;
                        }));
                        setShowImportIA(false); setImportIAPreview(null); setImportIAErro("");
                      }} style={{padding:"7px 14px",background:"#00695c",border:"none",borderRadius:6,color:"#fff",fontSize:12,fontWeight:700,cursor:"pointer"}}>✓ Atualizar {importIAPreview.filter(l=>l.matchIdx>=0).length} item(ns)</button>
                    )}
                  </div>
                </div>
              </div>
            )}

            {/* Catálogo de consulta (Agrofit): só nome + ingrediente ativo, usado pelo botão
                "Preencher I.A." da Programação. Não vira item de estoque nem sincroniza. */}
            {showImportCatalogo && (
              <div style={{position:"fixed",inset:0,background:"rgba(0,0,0,0.4)",display:"flex",alignItems:"center",justifyContent:"center",zIndex:1000,padding:16}}>
                <div style={{background:"var(--t-bg-ffffff, #fff)",borderRadius:10,padding:20,maxWidth:640,width:"100%",maxHeight:"85vh",overflowY:"auto"}}>
                  <div style={{fontWeight:700,fontSize:14,color:"var(--t-fg-5e35b1, #5e35b1)",marginBottom:10}}>📚 Catálogo de Ingrediente Ativo</div>
                  <div style={{fontSize:12,color:"var(--t-fg-666666, #666)",marginBottom:12}}>
                    Arquivo .xlsx, .xls ou .csv com colunas <b>Nome</b> (ou Produto) e <b>Ingrediente Ativo</b> — por exemplo a lista do Agrofit com os produtos registrados no Brasil.
                    Isso <b>não</b> vira item de estoque: fica só como lista de consulta pro botão <b>🧪 Preencher I.A.</b> da Programação.
                    Importar de novo substitui o catálogo inteiro. Ele fica guardado neste aparelho, então precisa ser importado uma vez em cada um.
                    {catalogoIA.length>0 && (()=>{
                      const amb = catalogoIA.filter(i=>i.amb);
                      return (
                        <div style={{marginTop:8,padding:"8px 10px",background:"var(--t-bg-f3e5f5, #f3e5f5)",borderRadius:6,color:"var(--t-fg-4a148c, #4a148c)"}}>
                          <div>Catálogo atual: <b>{(catalogoIA.length-amb.length).toLocaleString("pt-BR")}</b> produto(s) utilizáveis
                            {amb.length>0 && <> · <b style={{color:"var(--t-fg-c62828, #c62828)"}}>{amb.length.toLocaleString("pt-BR")}</b> com ingrediente conflitante (não são usados)</>}
                          </div>
                          {amb.length>0 && (
                            <div style={{marginTop:4,fontSize:11,color:"var(--t-fg-7b1fa2, #7b1fa2)"}}>
                              Ex.: {amb.slice(0,4).map(i=>i.nome).join(", ")}{amb.length>4?"…":""} — o mesmo nome aparece no arquivo com composições diferentes.
                            </div>
                          )}
                          {/* Consulta rápida: "por que esse produto veio com o I.A. errado?" —
                              mostra exatamente o que o arquivo trouxe pra esse nome. */}
                          <div style={{marginTop:8}}>
                            <input value={buscaCatalogo} onChange={e=>setBuscaCatalogo(e.target.value)}
                              placeholder="Procurar um produto no catálogo (ex: aprove)"
                              style={{width:"100%",padding:"6px 10px",fontSize:12,border:"1px solid var(--t-bd-ce93d8, #ce93d8)",borderRadius:6,outline:"none"}}/>
                            {buscaCatalogo.trim().length>1 && (()=>{
                              const alvo = normalizarNome(buscaCatalogo);
                              const achados = catalogoIA.filter(i => normalizarNome(i.nome).includes(alvo)).slice(0,12);
                              return (
                                <div style={{marginTop:6,background:"var(--t-bg-ffffff, #fff)",borderRadius:6,padding:"6px 8px",maxHeight:180,overflowY:"auto"}}>
                                  {achados.length===0
                                    ? <div style={{fontSize:11,color:"var(--t-fg-c62828, #c62828)"}}>Nenhum produto com esse nome no catálogo — por isso o campo fica em branco (ou o I.A. veio do estoque / de outro produto da Programação).</div>
                                    : achados.map((i,k)=>(
                                        <div key={k} style={{fontSize:11,padding:"3px 0",borderBottom:k<achados.length-1?"1px solid var(--t-bd-f0f0f0, #f0f0f0)":"none"}}>
                                          <b>{i.amb?"⚠ ":""}{i.nome}</b> — <span style={{color:i.amb?"var(--t-fg-c62828, #c62828)":"var(--t-fg-555555, #555)"}}>{i.ia}</span>
                                        </div>
                                      ))}
                                </div>
                              );
                            })()}
                          </div>
                          <div style={{display:"flex",gap:6,marginTop:8,flexWrap:"wrap"}}>
                            <button onClick={()=>exportarCatalogoIA(false)}
                              style={{padding:"4px 10px",background:"#5e35b1",border:"none",borderRadius:5,color:"#fff",fontSize:11,cursor:"pointer"}}>📊 Baixar catálogo limpo</button>
                            {amb.length>0 && (
                              <button onClick={()=>exportarCatalogoIA(true)}
                                style={{padding:"4px 10px",background:"none",border:"1px solid var(--t-bd-ce93d8, #ce93d8)",borderRadius:5,color:"var(--t-fg-6a1b9a, #6a1b9a)",fontSize:11,cursor:"pointer"}}>⚠ Baixar os conflitantes ({amb.length})</button>
                            )}
                          </div>
                        </div>
                      );
                    })()}
                  </div>
                  {!importCatalogoPreview ? (<>
                    <input type="file" accept=".xlsx,.xls,.csv" disabled={!!importCatalogoProcessando} onChange={async e=>{
                      const file = e.target.files[0]; if (!file) return;
                      e.target.value = "";
                      setImportCatalogoErro("");
                      const isCsv = /\.csv$/i.test(file.name);
                      // Um .xlsx grande precisa ser carregado inteiro na memória pelo SheetJS (não dá
                      // pra ler em pedaços como o CSV) — arriscado demais acima de certo tamanho, então
                      // avisa antes de tentar em vez de arriscar travar/fechar a aba.
                      const LIMITE_XLSX = 50*1024*1024;
                      if (!isCsv && file.size > LIMITE_XLSX) {
                        setImportCatalogoErro(`⚠ Esse arquivo Excel tem ${(file.size/1024/1024).toFixed(0)} MB — grande demais pra abrir com segurança (pode travar ou fechar a aba). Abra no Excel ou LibreOffice e use "Salvar como" → CSV, depois importe o CSV — o mesmo conteúdo fica bem mais leve nesse formato.`);
                        return;
                      }
                      setImportCatalogoProcessando({ etapa:"lendo", feitas:0, total: file.size });
                      // Solta a thread antes de começar, pra o aviso "Lendo o arquivo…" aparecer na
                      // tela antes do trabalho pesado — sem isso a aba ficava travada, sem nenhum
                      // sinal de que estava funcionando, enquanto processava um Agrofit de verdade.
                      await new Promise(r=>setTimeout(r,0));
                      try {
                        let linhas, totalLinhas;
                        if (isCsv) {
                          // CSV grande: lido em pedaços direto do disco, nunca carregando o arquivo
                          // inteiro nem as colunas que não usamos na memória (ver lerCatalogoIAStreaming).
                          const resultado = await lerCatalogoIAStreaming(file, p => setImportCatalogoProcessando(p));
                          linhas = resultado.linhas; totalLinhas = resultado.totalLinhas;
                        } else {
                          const rows = await readSpreadsheetRows(file);
                          const mapeadas = rows.map(row => mapRowByAliases(row, ALIASES_ESTOQUE_INSUMOS))
                            .map(m => ({ nome:String(m.nome||"").trim(), ia:String(m.ingredienteAtivo||"").trim() }))
                            .filter(l => l.nome && l.ia);
                          // O Agrofit lista uma linha por REGISTRO, não por produto: o mesmo nome
                          // comercial aparece várias vezes, de titulares diferentes — e cada registro
                          // escreve o MESMO ingrediente ativo com pontuação, ordem ou concentração um
                          // pouco diferentes ("Glifosato, sal de isopropilamina - 480 g/L" numa linha,
                          // "Glifosato (sal de isopropilamina) 480 g/L" noutra). Comparar essas strings
                          // por igualdade exata tratava isso como composições DIFERENTES e marcava o
                          // nome inteiro como conflitante — excluído de todo preenchimento — quando na
                          // real é o mesmo produto, só escrito de outro jeito.
                          //
                          // Processado em lotes, soltando a thread entre um e outro, pra não travar a
                          // aba num catálogo de milhares de linhas.
                          const porNome = new Map();
                          const LOTE = 1500;
                          for (let i=0; i<mapeadas.length; i+=LOTE) {
                            mapeadas.slice(i, i+LOTE).forEach(l => {
                              const k = normalizarNome(l.nome);
                              if (!porNome.has(k)) porNome.set(k, { nome:l.nome, ias:[l.ia] });
                              else {
                                const g = porNome.get(k);
                                if (l.nome.length > g.nome.length) g.nome = l.nome;
                                const kIA = normalizarNome(l.ia);
                                const iIgual = g.ias.findIndex(x => normalizarNome(x)===kIA || similaridadeNomes(x, l.ia) >= LIMIAR_MESMA_IA);
                                if (iIgual < 0) g.ias.push(l.ia);
                                else if (l.ia.length > g.ias[iIgual].length) g.ias[iIgual] = l.ia;
                              }
                            });
                            setImportCatalogoProcessando({ etapa:"comparando", feitas:Math.min(i+LOTE, mapeadas.length), total:mapeadas.length });
                            await new Promise(r=>setTimeout(r,0));
                          }
                          linhas = [...porNome.values()].map(g => g.ias.length===1
                            ? { nome:g.nome, ia:g.ias[0] }
                            : { nome:g.nome, ia:g.ias.join("  |  "), amb:true });
                          totalLinhas = mapeadas.length;
                        }
                        if (!linhas.length) setImportCatalogoErro("⚠ Nenhuma linha reconhecida. O arquivo precisa ter as colunas Nome e Ingrediente Ativo preenchidas.");
                        else { setImportCatalogoPreview(linhas); setImportCatalogoLidas(totalLinhas); }
                      } catch (err) { setImportCatalogoErro("❌ Erro ao ler o arquivo: "+err.message); }
                      setImportCatalogoProcessando(null);
                    }} style={{marginBottom:10}}/>
                    {importCatalogoProcessando && (
                      <div style={{fontSize:12,color:"var(--t-fg-5e35b1, #5e35b1)",marginBottom:10}}>
                        ⏳ {importCatalogoProcessando.etapa==="lendo"
                          ? (importCatalogoProcessando.total
                              ? `Lendo o arquivo… ${(importCatalogoProcessando.feitas/1024/1024).toFixed(1)} de ${(importCatalogoProcessando.total/1024/1024).toFixed(1)} MB`
                              : "Lendo o arquivo…")
                          : `Comparando produtos… ${importCatalogoProcessando.feitas.toLocaleString("pt-BR")} de ${importCatalogoProcessando.total.toLocaleString("pt-BR")}`}
                      </div>
                    )}
                  </>) : (
                    <>
                      {(()=>{
                        const amb = importCatalogoPreview.filter(l=>l.amb).length;
                        return (
                          <div style={{fontSize:12,color:"var(--t-fg-334155, #334155)",marginBottom:8}}>
                            <b>{importCatalogoLidas.toLocaleString("pt-BR")}</b> linha(s) lida(s) →{" "}
                            <b>{(importCatalogoPreview.length-amb).toLocaleString("pt-BR")}</b> produto(s) utilizáveis
                            {amb>0 && <> e <b style={{color:"var(--t-fg-c62828, #c62828)"}}>{amb.toLocaleString("pt-BR")}</b> com o mesmo nome em composições diferentes (guardados, mas nunca usados pra preencher)</>}.
                            {" "}Amostra:
                          </div>
                        );
                      })()}
                      <div style={{overflowX:"auto",marginBottom:14}}>
                        <table style={{width:"100%",borderCollapse:"collapse",fontSize:11}}>
                          <thead><tr style={{background:"var(--t-bg-f5f5f5, #f5f5f5)"}}>
                            {["Nome","Ingrediente Ativo"].map(h=>(
                              <th key={h} style={{padding:"5px 7px",textAlign:"left",color:"var(--t-fg-888888, #888)",textTransform:"uppercase",fontSize:9,whiteSpace:"nowrap"}}>{h}</th>
                            ))}
                          </tr></thead>
                          <tbody>
                            {[...importCatalogoPreview].sort((a,b)=>(b.amb?1:0)-(a.amb?1:0)).slice(0,15).map((l,i)=>(
                              <tr key={i} style={{background:i%2===0?"var(--t-bg-ffffff, #fff)":"var(--t-bg-fafafa, #fafafa)"}}>
                                <td style={{padding:"5px 7px",fontWeight:600}}>{l.amb?"⚠ ":""}{l.nome}</td>
                                <td style={{padding:"5px 7px",color:l.amb?"var(--t-fg-c62828, #c62828)":"var(--t-fg-888888, #888)"}}>{l.ia}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </>
                  )}
                  {importCatalogoErro && <div style={{fontSize:12,color:"var(--t-fg-c62828, #c62828)",marginBottom:10}}>{importCatalogoErro}</div>}
                  <div style={{display:"flex",justifyContent:"space-between",gap:8}}>
                    <div>
                      {catalogoIA.length>0 && !importCatalogoPreview && (
                        <button onClick={()=>{ if(window.confirm(`Apagar o catálogo de ${catalogoIA.length.toLocaleString("pt-BR")} produto(s)?`)) setCatalogoIA([]); }}
                          style={{padding:"7px 14px",background:"none",border:"1px solid var(--t-bd-ef9a9a, #ef9a9a)",borderRadius:6,color:"var(--t-fg-c62828, #c62828)",fontSize:12,cursor:"pointer"}}>🗑 Apagar catálogo</button>
                      )}
                    </div>
                    <div style={{display:"flex",gap:8}}>
                      <button onClick={()=>{setShowImportCatalogo(false);setImportCatalogoPreview(null);setImportCatalogoErro("");}}
                        style={{padding:"7px 14px",background:"var(--t-bg-eeeeee, #eee)",border:"none",borderRadius:6,fontSize:12,cursor:"pointer"}}>Cancelar</button>
                      {importCatalogoPreview && (
                        <button onClick={()=>{
                          setCatalogoIA(importCatalogoPreview);
                          setShowImportCatalogo(false); setImportCatalogoPreview(null); setImportCatalogoErro("");
                        }} style={{padding:"7px 14px",background:"#5e35b1",border:"none",borderRadius:6,color:"#fff",fontSize:12,fontWeight:700,cursor:"pointer"}}>✓ Guardar catálogo</button>
                      )}
                    </div>
                  </div>
                </div>
              </div>
            )}

            {addingMovimentacao && (
              <div style={formCardSt}>
                <div style={{fontWeight:700,fontSize:12,color:"var(--t-fg-334155, #334155)",marginBottom:10}}>Ajuste manual de estoque (entrada/saída avulsa)</div>
                <div style={{display:"flex",gap:8,flexWrap:"wrap",alignItems:"flex-end"}}>
                  <div style={{flex:"2 1 220px"}}>
                    <label style={lblSt}>Produto</label>
                    <select value={newMovimentacao.produtoId} onChange={e=>setNewMovimentacao(p=>({...p,produtoId:e.target.value}))} style={inpSt}>
                      <option value="">Selecione...</option>
                      {insumosEstoqueRecords.slice().sort((a,b)=>(a.nome||"").localeCompare(b.nome||"")).map(p=>(
                        <option key={p.id} value={p.id}>{p.nome} ({fmtN(p.quantidade,1)} {p.unidade})</option>
                      ))}
                    </select>
                  </div>
                  <div style={{flex:"1 1 110px"}}>
                    <label style={lblSt}>Tipo</label>
                    <select value={newMovimentacao.tipo} onChange={e=>setNewMovimentacao(p=>({...p,tipo:e.target.value}))} style={inpSt}>
                      <option value="Entrada">Entrada</option>
                      <option value="Saída">Saída</option>
                    </select>
                  </div>
                  <div style={{flex:"1 1 110px"}}>
                    <label style={lblSt}>Quantidade</label>
                    <input type="number" step="any" value={newMovimentacao.quantidade} onChange={e=>setNewMovimentacao(p=>({...p,quantidade:e.target.value}))} style={inpSt}/>
                  </div>
                  <div style={{flex:"2 1 200px"}}>
                    <label style={lblSt}>Motivo</label>
                    <input placeholder="Ex: acerto de contagem" value={newMovimentacao.motivo} onChange={e=>setNewMovimentacao(p=>({...p,motivo:e.target.value}))} style={inpSt}/>
                  </div>
                  <button onClick={submitMovimentacao} style={{padding:"9px 18px",background:"#334155",border:"none",borderRadius:6,color:"#fff",fontSize:12,fontWeight:700,cursor:"pointer"}}>Confirmar</button>
                </div>
                {movimentacaoSubmitError && <div style={{marginTop:8,color:"var(--t-fg-c62828, #c62828)",fontSize:12,fontWeight:600}}>⚠ {movimentacaoSubmitError}</div>}
              </div>
            )}

            <div style={{background:"var(--t-bg-ffffff, #fff)",borderRadius:6,overflow:"hidden",boxShadow:"0 1px 4px rgba(0,0,0,0.07)"}}>
              <div style={{overflowX:"auto"}}>
              <table style={{width:"100%",borderCollapse:"collapse",fontSize:12}}>
                <thead>
                  <tr style={{background:"var(--t-bg-f1f5f9, #f1f5f9)"}}>
                    {["Categoria","Produto","Ing. Ativo","Unid.","Qtd.","Custo méd.","Valor Total",""].map(h=>(
                      <th key={h} style={{padding:"7px 9px",textAlign:h==="Qtd."||h==="Custo méd."||h==="Valor Total"?"right":h===""?"center":"left",color:"var(--t-fg-1e293b, #1e293b)",fontSize:10,letterSpacing:1,textTransform:"uppercase",borderBottom:"1px solid #0002",whiteSpace:"nowrap"}}>{h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {itensFiltrados.map((r,i)=>{
                    return (
                      <tr key={r.id} style={{background:i%2===0?"var(--t-bg-ffffff, #fff)":"var(--t-bg-fafafa, #fafafa)"}}>
                        <td style={{padding:"6px 9px"}}>
                          <span style={{padding:"2px 8px",borderRadius:3,fontSize:10,fontWeight:600,color:tc(COR_GRUPO_ESTOQUE[r.categoria],"fg")||"var(--t-fg-555555, #555)",background:tc(COR_GRUPO_BG[r.categoria],"bg")||"var(--t-bg-eeeeee, #eee)",border:`1px solid ${COR_GRUPO_ESTOQUE[r.categoria]||"var(--t-bd-cccccc, #ccc)"}33`}}>{r.categoria}</span>
                        </td>
                        <td style={{padding:"6px 9px",fontWeight:600}}><RecEditCell recKey={"insumoEstoque|"+r.id} field="nome" value={r.nome} onCommit={val=>updateRecordField(setInsumosEstoqueRecords,r.id,"nome",val)}/></td>
                        <td style={{padding:"6px 9px",color:"var(--t-fg-888888, #888)",fontSize:11}}><RecEditCell recKey={"insumoEstoque|"+r.id} field="ingredienteAtivo" value={r.ingredienteAtivo} onCommit={val=>updateRecordField(setInsumosEstoqueRecords,r.id,"ingredienteAtivo",val)}/></td>
                        <td style={{padding:"6px 9px",color:"var(--t-fg-888888, #888)"}}><RecEditCell recKey={"insumoEstoque|"+r.id} field="unidade" value={r.unidade} onCommit={val=>updateRecordField(setInsumosEstoqueRecords,r.id,"unidade",val)}/></td>
                        <td style={{padding:"6px 9px",textAlign:"right"}}><RecEditCell recKey={"insumoEstoque|"+r.id} field="quantidade" type="number" align="right" value={fmtN(r.quantidade,1)} onCommit={val=>updateRecordField(setInsumosEstoqueRecords,r.id,"quantidade",val,true)}/></td>
                        <td style={{padding:"6px 9px",textAlign:"right",color:"var(--t-fg-888888, #888)"}}>{r.custoMedio ? fmt(r.custoMedio) : "—"}</td>
                        <td style={{padding:"6px 9px",textAlign:"right",fontWeight:600,color:"var(--t-fg-334155, #334155)"}}>{r.custoMedio ? fmt((r.quantidade||0)*r.custoMedio) : "—"}</td>
                        <td style={{padding:"6px 4px",textAlign:"center"}}>
                          <button onClick={()=>{if(window.confirm("Remover este item do estoque?"))deleteRecord(setInsumosEstoqueRecords,r.id);}} style={{background:"none",border:"none",cursor:"pointer",color:"#e57373",fontSize:14}}>✕</button>
                        </td>
                      </tr>
                    );
                  })}
                  {addingInsumoEstoque && (
                    <tr style={{background:"var(--t-bg-fffde7, #fffde7)"}}>
                      <td style={{padding:"5px 6px"}}>
                        <select value={newInsumoEstoque.categoria} onChange={e=>setNewInsumoEstoque(p=>({...p,categoria:e.target.value}))}
                          style={{width:"100%",padding:"3px 5px",fontSize:11,border:"1px solid var(--t-bd-cccccc, #ccc)",borderRadius:3}}>
                          {GRUPOS_ESTOQUE_INSUMOS.map(c=><option key={c} value={c}>{c}</option>)}
                        </select>
                      </td>
                      <td style={{padding:"5px 6px"}}><input placeholder="Nome do produto" value={newInsumoEstoque.nome} onChange={e=>setNewInsumoEstoque(p=>({...p,nome:e.target.value}))} style={{width:"100%",padding:"3px 5px",fontSize:11,border:"1px solid var(--t-bd-cccccc, #ccc)",borderRadius:3}}/></td>
                      <td style={{padding:"5px 6px"}}>
                        <div style={{display:"flex",gap:3,alignItems:"center"}}>
                          <input placeholder="Ing. ativo" value={newInsumoEstoque.ingredienteAtivo} onChange={e=>setNewInsumoEstoque(p=>({...p,ingredienteAtivo:e.target.value}))} style={{width:"100%",padding:"3px 5px",fontSize:11,border:"1px solid var(--t-bd-cccccc, #ccc)",borderRadius:3}}/>
                          <a href={agrofitSearchUrl(newInsumoEstoque.nome)} target="_blank" rel="noopener noreferrer" title="Buscar ingrediente ativo" style={{fontSize:13,textDecoration:"none",flexShrink:0}}>🔍</a>
                        </div>
                      </td>
                      <td style={{padding:"5px 6px"}}>
                        <select value={newInsumoEstoque.unidade} onChange={e=>setNewInsumoEstoque(p=>({...p,unidade:e.target.value}))}
                          style={{width:"100%",padding:"3px 5px",fontSize:11,border:"1px solid var(--t-bd-cccccc, #ccc)",borderRadius:3}}>
                          {UNIDADES_ESTOQUE_INSUMOS.map(u=><option key={u} value={u}>{u}</option>)}
                        </select>
                      </td>
                      <td style={{padding:"5px 6px"}}><input placeholder="Qtd." type="number" step="any" value={newInsumoEstoque.quantidade} onChange={e=>setNewInsumoEstoque(p=>({...p,quantidade:e.target.value}))} style={{width:"100%",padding:"3px 5px",fontSize:11,border:"1px solid var(--t-bd-cccccc, #ccc)",borderRadius:3,textAlign:"right"}}/></td>
                      <td style={{padding:"5px 6px",color:"var(--t-fg-bbbbbb, #bbb)",fontSize:10,textAlign:"center"}}>—</td>
                      <td style={{padding:"5px 6px",color:"var(--t-fg-bbbbbb, #bbb)",fontSize:10,textAlign:"center"}}>—</td>
                      <td style={{padding:"5px 6px"}}>
                        <button onClick={submitInsumoEstoque} style={{background:"#334155",color:"#fff",border:"none",borderRadius:4,padding:"3px 8px",cursor:"pointer",fontSize:12,marginRight:3}}>✓</button>
                        <button onClick={()=>{setAddingInsumoEstoque(false);setInsumoEstoqueSubmitError("");}} style={{background:"var(--t-bg-eeeeee, #eee)",border:"none",borderRadius:4,padding:"3px 6px",cursor:"pointer",fontSize:12}}>✕</button>
                      </td>
                    </tr>
                  )}
                  {addingInsumoEstoque && insumoEstoqueSubmitError && (
                    <tr style={{background:"var(--t-bg-fffde7, #fffde7)"}}><td colSpan={8} style={{padding:"2px 9px 8px",color:"var(--t-fg-c62828, #c62828)",fontSize:11,fontWeight:600}}>⚠ {insumoEstoqueSubmitError}</td></tr>
                  )}
                  {itensFiltrados.length===0 && !addingInsumoEstoque && (
                    <tr><td colSpan={8} style={{padding:"20px",textAlign:"center",color:"var(--t-fg-bbbbbb, #bbb)",fontSize:12}}>{busca||insumoEstoqueCatFiltro!=="Todas" ? "Nenhum item encontrado." : "Nenhum item cadastrado no estoque."}</td></tr>
                  )}
                </tbody>
              </table>
              </div>
            </div>

            {movimentacoesEstoqueRecords.length>0 && (
              <div style={{marginTop:20}}>
                <div style={{fontSize:13,fontWeight:700,color:"var(--t-fg-334155, #334155)",marginBottom:10}}>Últimos ajustes manuais</div>
                <div style={{background:"var(--t-bg-ffffff, #fff)",borderRadius:6,overflow:"hidden",boxShadow:"0 1px 4px rgba(0,0,0,0.07)"}}>
                  <div style={{overflowX:"auto"}}>
                  <table style={{width:"100%",borderCollapse:"collapse",fontSize:12}}>
                    <thead>
                      <tr style={{background:"var(--t-bg-f1f5f9, #f1f5f9)"}}>
                        {["Data","Produto","Tipo","Qtd.","Antes","Depois","Motivo"].map(h=>(
                          <th key={h} style={{padding:"6px 8px",textAlign:h==="Qtd."||h==="Antes"||h==="Depois"?"right":"left",color:"var(--t-fg-334155, #334155)",fontSize:10,letterSpacing:1,textTransform:"uppercase",whiteSpace:"nowrap"}}>{h}</th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {[...movimentacoesEstoqueRecords].sort((a,b)=>(b.id||"").localeCompare(a.id||"")).slice(0,20).map(m=>(
                        <tr key={m.id}>
                          <td style={{padding:"6px 8px",color:"var(--t-fg-888888, #888)",fontSize:11,whiteSpace:"nowrap"}}>{m.data}</td>
                          <td style={{padding:"6px 8px",fontWeight:600}}>{m.nome}</td>
                          <td style={{padding:"6px 8px",color:m.tipo==="Entrada"?"var(--t-fg-2e7d32, #2e7d32)":"var(--t-fg-c62828, #c62828)"}}>{m.tipo}</td>
                          <td style={{padding:"6px 8px",textAlign:"right"}}>{m.tipo==="Entrada"?"+":"-"}{fmtN(m.quantidade,1)} {m.unidade}</td>
                          <td style={{padding:"6px 8px",textAlign:"right",color:"var(--t-fg-888888, #888)"}}>{fmtN(m.estoqueAntes,1)}</td>
                          <td style={{padding:"6px 8px",textAlign:"right",color:"var(--t-fg-888888, #888)"}}>{fmtN(m.estoqueDepois,1)}</td>
                          <td style={{padding:"6px 8px",color:"var(--t-fg-aaaaaa, #aaa)",fontSize:11}}>{m.motivo||"—"}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  </div>
                </div>
              </div>
            )}
            </>)}

            {/* ══ ÁREAS ══ */}
            {insumoSubTab==="areas" && (()=>{
              const areasOrdenadas = [...areasRecords].sort((a,b)=>(a.nome||"").localeCompare(b.nome||""));
              const areaTotalCadastrada = areasRecords.reduce((s,a)=>s+(a.areaHa||0),0);
              return (
                <div>
                  <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fit,minmax(160px,1fr))",gap:12,marginBottom:14}}>
                    <div style={cardSt}><div style={{fontSize:11,color:"var(--t-fg-888888, #888)"}}>Áreas cadastradas</div><div style={{fontSize:18,fontWeight:800,color:"var(--t-fg-334155, #334155)"}}>{areasRecords.length}</div></div>
                    <div style={cardSt}><div style={{fontSize:11,color:"var(--t-fg-888888, #888)"}}>Área total</div><div style={{fontSize:18,fontWeight:800,color:"var(--t-fg-334155, #334155)"}}>{fmtN(areaTotalCadastrada,1)} ha</div></div>
                  </div>

                  <div style={{display:"flex",marginBottom:14}}>
                    <button onClick={()=>{setAddingArea(a=>!a);setAreaSubmitError("");setAreaKmlMsg(null);}}
                      style={{padding:"8px 16px",background:addingArea?"var(--t-bg-eeeeee, #eee)":"#334155",border:"none",borderRadius:6,color:addingArea?"var(--t-fg-555555, #555)":"#fff",fontSize:12,fontWeight:700,cursor:"pointer"}}>
                      {addingArea ? "✕ Cancelar" : "+ Nova área"}
                    </button>
                  </div>

                  {addingArea && (
                    <div style={formCardSt}>
                      <div style={{fontWeight:700,fontSize:14,color:"var(--t-fg-1e293b, #1e293b)",marginBottom:14}}>Nova área (talhão)</div>
                      <label style={lblSt}>Arquivo KML (opcional — se tiver mais de um talhão, importa todos de uma vez)</label>
                      <div style={{margin:"6px 0 4px"}}>
                        <input type="file" accept=".kml" onChange={handleAreaKmlUpload}/>
                      </div>
                      {areaKmlMsg && <div style={{fontSize:12,marginBottom:10,color:areaKmlMsg.ok?"var(--t-fg-2e7d32, #2e7d32)":"var(--t-fg-c62828, #c62828)"}}>{areaKmlMsg.texto}</div>}
                      <div style={{display:"flex",gap:10,flexWrap:"wrap"}}>
                        <div style={{flex:"2 1 220px"}}>
                          <label style={lblSt}>Nome da área</label>
                          <input placeholder="Ex: Lote 11" value={newArea.nome} onChange={e=>setNewArea(p=>({...p,nome:e.target.value}))} style={inpSt}/>
                        </div>
                        <div style={{flex:"1 1 120px"}}>
                          <label style={lblSt}>Área (ha)</label>
                          <input type="number" step="any" value={newArea.areaHa} onChange={e=>setNewArea(p=>({...p,areaHa:e.target.value}))} style={inpSt}/>
                        </div>
                      </div>
                      <div style={{marginTop:12}}>
                        <label style={lblSt}>Observação</label>
                        <input value={newArea.obs} onChange={e=>setNewArea(p=>({...p,obs:e.target.value}))} style={inpSt}/>
                      </div>
                      {areaSubmitError && <div style={{marginTop:12,color:"var(--t-fg-c62828, #c62828)",fontSize:12,fontWeight:600}}>⚠ {areaSubmitError}</div>}
                      <div style={{display:"flex",gap:10,marginTop:18}}>
                        <button onClick={()=>{setAddingArea(false);setAreaSubmitError("");setAreaKmlMsg(null);}}
                          style={{padding:"12px 20px",background:"var(--t-bg-f5f5f5, #f5f5f5)",border:"none",borderRadius:4,fontSize:13,fontWeight:600,cursor:"pointer",color:"var(--t-fg-666666, #666)"}}>Cancelar</button>
                        <button onClick={submitArea}
                          style={{flex:1,padding:"12px 20px",background:"#334155",border:"none",borderRadius:4,color:"#fff",fontSize:13,fontWeight:700,cursor:"pointer"}}>✓ Salvar área</button>
                      </div>
                    </div>
                  )}

                  <div style={{background:"var(--t-bg-ffffff, #fff)",borderRadius:6,overflow:"hidden",boxShadow:"0 1px 4px rgba(0,0,0,0.07)"}}>
                    <div style={{overflowX:"auto"}}>
                    <table style={{width:"100%",borderCollapse:"collapse",fontSize:12}}>
                      <thead>
                        <tr style={{background:"var(--t-bg-f1f5f9, #f1f5f9)"}}>
                          {["Área","Ha","Obs",""].map(h=>(
                            <th key={h} style={{padding:"7px 9px",textAlign:h==="Ha"?"right":h===""?"center":"left",color:"var(--t-fg-1e293b, #1e293b)",fontSize:10,letterSpacing:1,textTransform:"uppercase",whiteSpace:"nowrap"}}>{h}</th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {areasOrdenadas.map((a,i)=>(
                          <tr key={a.id} style={{background:i%2===0?"var(--t-bg-ffffff, #fff)":"var(--t-bg-fafafa, #fafafa)"}}>
                            <td style={{padding:"6px 9px",fontWeight:600}}><RecEditCell recKey={"area|"+a.id} field="nome" value={a.nome} onCommit={val=>updateRecordField(setAreasRecords,a.id,"nome",val)}/></td>
                            <td style={{padding:"6px 9px",textAlign:"right"}}><RecEditCell recKey={"area|"+a.id} field="areaHa" type="number" align="right" value={fmtN(a.areaHa,2)} onCommit={val=>updateRecordField(setAreasRecords,a.id,"areaHa",val,true)}/></td>
                            <td style={{padding:"6px 9px",color:"var(--t-fg-aaaaaa, #aaa)",fontSize:11}}><RecEditCell recKey={"area|"+a.id} field="obs" value={a.obs} onCommit={val=>updateRecordField(setAreasRecords,a.id,"obs",val)}/></td>
                            <td style={{padding:"6px 4px",textAlign:"center"}}>
                              <button onClick={()=>{if(window.confirm("Remover esta área? Safras e aplicações que já usam ela mantêm só o nome salvo."))deleteRecord(setAreasRecords,a.id);}} style={{background:"none",border:"none",cursor:"pointer",color:"#e57373",fontSize:14}}>✕</button>
                            </td>
                          </tr>
                        ))}
                        {areasOrdenadas.length===0 && (
                          <tr><td colSpan={4} style={{padding:"20px",textAlign:"center",color:"var(--t-fg-bbbbbb, #bbb)",fontSize:12}}>Nenhuma área cadastrada ainda.</td></tr>
                        )}
                      </tbody>
                    </table>
                    </div>
                  </div>
                </div>
              );
            })()}

            {/* ══ SAFRAS (ciclos de cultivo) ══ */}
            {insumoSubTab==="safras" && (()=>{
              const ciclosOrdenados = [...ciclosRecords].sort((a,b)=>(b.id||"").localeCompare(a.id||""));
              return (
                <div>
                  <div style={{display:"flex",marginBottom:14}}>
                    <button onClick={()=>{setAddingCiclo(a=>!a);setCicloSubmitError("");}}
                      style={{padding:"8px 16px",background:addingCiclo?"var(--t-bg-eeeeee, #eee)":"#334155",border:"none",borderRadius:6,color:addingCiclo?"var(--t-fg-555555, #555)":"#fff",fontSize:12,fontWeight:700,cursor:"pointer"}}>
                      {addingCiclo ? "✕ Cancelar" : "+ Nova safra"}
                    </button>
                  </div>

                  {addingCiclo && (
                    <div style={formCardSt}>
                      <div style={{fontWeight:700,fontSize:14,color:"var(--t-fg-1e293b, #1e293b)",marginBottom:14}}>Nova safra</div>
                      <div style={{display:"flex",gap:10,flexWrap:"wrap"}}>
                        <div style={{flex:"2 1 220px"}}>
                          <label style={lblSt}>Nome da safra</label>
                          <input placeholder="Ex: Safra Soja 26/27" value={newCiclo.nome} onChange={e=>setNewCiclo(p=>({...p,nome:e.target.value}))} style={inpSt}/>
                        </div>
                        <div style={{flex:"1 1 160px"}}>
                          <label style={lblSt}>Cultura</label>
                          <select value={newCiclo.cultura} onChange={e=>setNewCiclo(p=>({...p,cultura:e.target.value}))} style={inpSt}>
                            {CULTURAS_CICLO.map(c=><option key={c} value={c}>{c}</option>)}
                          </select>
                        </div>
                        <div style={{flex:"1 1 140px"}}>
                          <label style={lblSt}>Início</label>
                          <input placeholder="dd/mm/aaaa" value={newCiclo.dataInicio} onChange={e=>setNewCiclo(p=>({...p,dataInicio:e.target.value}))} style={inpSt}/>
                        </div>
                      </div>

                      <div style={{marginTop:14}}>
                        <label style={lblSt}>Áreas desta safra</label>
                        <div style={{display:"flex",flexWrap:"wrap",gap:6,marginTop:8}}>
                          {areasRecords.map(a=>{
                            const sel = newCiclo.areaIds.includes(a.id);
                            return (
                              <button key={a.id} onClick={()=>toggleAreaCiclo(a.id)}
                                style={{padding:"6px 12px",borderRadius:4,border:`1px solid ${sel?"#334155":"var(--t-bd-cccccc, #ccc)"}`,background:sel?"#334155":"var(--t-bg-ffffff, #fff)",color:sel?"#fff":"var(--t-fg-444444, #444)",fontSize:12,cursor:"pointer"}}>
                                {sel?"✓ ":""}{a.nome} ({fmtN(a.areaHa,1)} ha)
                              </button>
                            );
                          })}
                          {areasRecords.length===0 && <div style={{color:"var(--t-fg-bbbbbb, #bbb)",fontSize:12}}>Cadastre áreas primeiro, na aba "Áreas".</div>}
                        </div>
                      </div>

                      <div style={{marginTop:14}}>
                        <label style={lblSt}>Observação</label>
                        <input value={newCiclo.obs} onChange={e=>setNewCiclo(p=>({...p,obs:e.target.value}))} style={inpSt}/>
                      </div>

                      {cicloSubmitError && <div style={{marginTop:12,color:"var(--t-fg-c62828, #c62828)",fontSize:12,fontWeight:600}}>⚠ {cicloSubmitError}</div>}

                      <div style={{display:"flex",gap:10,marginTop:18}}>
                        <button onClick={()=>{setAddingCiclo(false);setCicloSubmitError("");}}
                          style={{padding:"12px 20px",background:"var(--t-bg-f5f5f5, #f5f5f5)",border:"none",borderRadius:4,fontSize:13,fontWeight:600,cursor:"pointer",color:"var(--t-fg-666666, #666)"}}>Cancelar</button>
                        <button onClick={submitCiclo}
                          style={{flex:1,padding:"12px 20px",background:"#334155",border:"none",borderRadius:4,color:"#fff",fontSize:13,fontWeight:700,cursor:"pointer"}}>✓ Salvar safra</button>
                      </div>
                    </div>
                  )}

                  {ciclosOrdenados.length===0 && (
                    <div style={{background:"var(--t-bg-ffffff, #fff)",borderRadius:6,padding:20,textAlign:"center",color:"var(--t-fg-bbbbbb, #bbb)",fontSize:12,boxShadow:"0 1px 4px rgba(0,0,0,0.07)"}}>Nenhuma safra cadastrada ainda.</div>
                  )}
                  {ciclosOrdenados.map(c=>{
                    const areasDoCiclo = areasRecords.filter(a=>(c.areaIds||[]).includes(a.id));
                    const areaTotalCiclo = areasDoCiclo.reduce((s,a)=>s+(a.areaHa||0),0);
                    const aplicacoesDoCiclo = aplicacoesRecords.filter(ap=>ap.cicloId===c.id);
                    const custoTotalCiclo = aplicacoesDoCiclo.filter(ap=>ap.status==="Realizado")
                      .reduce((s,ap)=>s+(ap.itens||[]).reduce((s2,it)=>s2+(it.custoTotal||0),0),0);
                    const aberto = expandedCicloId===c.id;
                    return (
                      <div key={c.id} style={{background:"var(--t-bg-ffffff, #fff)",borderRadius:6,marginBottom:8,boxShadow:"0 1px 4px rgba(0,0,0,0.07)",overflow:"hidden"}}>
                        <div onClick={()=>setExpandedCicloId(id=>id===c.id?null:c.id)} style={{padding:"12px 16px",cursor:"pointer",display:"flex",justifyContent:"space-between",alignItems:"center",gap:10,flexWrap:"wrap"}}>
                          <div>
                            <div style={{fontWeight:700,color:"var(--t-fg-1a3a1a, #1a3a1a)"}}>{aberto?"▼":"▶"} {c.nome}</div>
                            <div style={{fontSize:11,color:"var(--t-fg-888888, #888)",marginTop:2}}>{c.cultura} · {fmtN(areaTotalCiclo,1)} ha em {areasDoCiclo.length} área(s) · {aplicacoesDoCiclo.length} aplicação(ões)</div>
                          </div>
                          <div style={{display:"flex",gap:8,alignItems:"center"}}>
                            {custoTotalCiclo>0 && <span style={{fontSize:12,fontWeight:700,color:"var(--t-fg-1e293b, #1e293b)"}}>{fmt(custoTotalCiclo)}</span>}
                            <span style={{padding:"3px 10px",borderRadius:4,fontSize:10,fontWeight:700,background:c.status==="Ativa"?"var(--t-bg-e8f5e9, #e8f5e9)":"var(--t-bg-eeeeee, #eee)",color:c.status==="Ativa"?"var(--t-fg-2e7d32, #2e7d32)":"var(--t-fg-888888, #888)"}}>{c.status}</span>
                          </div>
                        </div>
                        {aberto && (
                          <div style={{padding:"0 16px 14px"}}>
                            <div style={{fontSize:12,color:"var(--t-fg-888888, #888)",marginBottom:8}}>Áreas: {areasDoCiclo.map(a=>a.nome).join(", ")||"—"}</div>
                            {c.obs && <div style={{fontSize:12,color:"var(--t-fg-888888, #888)",fontStyle:"italic",marginBottom:8}}>Obs: {c.obs}</div>}
                            <div style={{display:"flex",gap:8,flexWrap:"wrap"}}>
                              {c.status==="Ativa"
                                ? <button onClick={()=>encerrarCiclo(c.id)} style={{padding:"6px 12px",background:"none",border:"1px solid var(--t-bd-bbbbbb, #bbb)",color:"var(--t-fg-666666, #666)",borderRadius:6,fontSize:11,cursor:"pointer"}}>Encerrar safra</button>
                                : <button onClick={()=>reabrirCiclo(c.id)} style={{padding:"6px 12px",background:"none",border:"1px solid #2e7d32",color:"var(--t-fg-2e7d32, #2e7d32)",borderRadius:6,fontSize:11,cursor:"pointer"}}>Reabrir safra</button>}
                              <button onClick={()=>{if(window.confirm("Remover esta safra? As aplicações vinculadas continuam existindo, só perdem o vínculo."))deleteRecord(setCiclosRecords,c.id);}}
                                style={{padding:"6px 12px",background:"none",border:"1px solid #e57373",color:"#e57373",borderRadius:6,fontSize:11,cursor:"pointer"}}>Remover</button>
                            </div>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              );
            })()}

            {/* ══ NOTAS FISCAIS ══ */}
            {insumoSubTab==="notas" && (()=>{
              const notasOrdenadas = [...notasFiscaisRecords].sort((a,b)=>(b.id||"").localeCompare(a.id||""));
              const totalGeralNotas = notasFiscaisRecords.reduce((s,n)=>s+(n.valorTotalNota||0),0);
              const precoAtualItem = (parseFloat(novoItemNota.precoUnitario)||0) * (parseFloat(novoItemNota.quantidade)||0);
              return (
                <div>
                  <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fit,minmax(160px,1fr))",gap:12,marginBottom:14}}>
                    <div style={cardSt}><div style={{fontSize:11,color:"var(--t-fg-888888, #888)"}}>Notas lançadas</div><div style={{fontSize:18,fontWeight:800,color:"var(--t-fg-334155, #334155)"}}>{notasFiscaisRecords.length}</div></div>
                    <div style={cardSt}><div style={{fontSize:11,color:"var(--t-fg-888888, #888)"}}>Valor total comprado</div><div style={{fontSize:18,fontWeight:800,color:"var(--t-fg-334155, #334155)"}}>{fmt(totalGeralNotas)}</div></div>
                  </div>

                  <div style={{display:"flex",marginBottom:14}}>
                    <button onClick={()=>{setAddingNota(a=>!a);setNotaSubmitError("");}}
                      style={{padding:"8px 16px",background:addingNota?"var(--t-bg-eeeeee, #eee)":"#334155",border:"none",borderRadius:6,color:addingNota?"var(--t-fg-555555, #555)":"#fff",fontSize:12,fontWeight:700,cursor:"pointer"}}>
                      {addingNota ? "✕ Cancelar" : "+ Nova nota fiscal"}
                    </button>
                  </div>

                  {addingNota && (
                    <div style={formCardSt}>
                      <div style={{fontWeight:700,fontSize:14,color:"var(--t-fg-1e293b, #1e293b)",marginBottom:14}}>Nova nota fiscal</div>
                      <div style={{display:"flex",gap:10,flexWrap:"wrap"}}>
                        <div style={{flex:"2 1 200px"}}>
                          <label style={lblSt}>Fornecedor</label>
                          <input placeholder="Ex: Insumos Agro LTDA" value={newNota.fornecedor} onChange={e=>setNewNota(p=>({...p,fornecedor:e.target.value}))} style={inpSt}/>
                        </div>
                        <div style={{flex:"1 1 140px"}}>
                          <label style={lblSt}>Número da nota</label>
                          <input placeholder="Nº" value={newNota.numero} onChange={e=>setNewNota(p=>({...p,numero:e.target.value}))} style={inpSt}/>
                        </div>
                        <div style={{flex:"1 1 140px"}}>
                          <label style={lblSt}>Data</label>
                          <input placeholder="dd/mm/aaaa" value={newNota.data} onChange={e=>setNewNota(p=>({...p,data:e.target.value}))} style={inpSt}/>
                        </div>
                      </div>

                      <div style={{marginTop:18,fontWeight:700,fontSize:12,color:"var(--t-fg-1e293b, #1e293b)"}}>Produtos da nota</div>
                      {newNota.itens.length>0 && (
                        <div style={{overflowX:"auto",marginTop:8}}>
                        <table style={{width:"100%",borderCollapse:"collapse",fontSize:12}}>
                          <thead>
                            <tr style={{background:"var(--t-bg-f1f5f9, #f1f5f9)"}}>
                              {["Produto","Preço unit.","Qtd.","Valor total",""].map(h=>(
                                <th key={h} style={{padding:"6px 8px",textAlign:h==="Produto"?"left":h===""?"center":"right",color:"var(--t-fg-1e293b, #1e293b)",fontSize:10,letterSpacing:1,textTransform:"uppercase",whiteSpace:"nowrap"}}>{h}</th>
                              ))}
                            </tr>
                          </thead>
                          <tbody>
                            {newNota.itens.map((it,idx)=>(
                              <tr key={idx} style={{background:idx%2===0?"var(--t-bg-ffffff, #fff)":"var(--t-bg-fafafa, #fafafa)"}}>
                                <td style={{padding:"6px 8px",fontWeight:600}}>{it.nome} {!it.produtoId && <span style={{fontSize:10,color:"var(--t-fg-334155, #334155)"}}>(novo)</span>}</td>
                                <td style={{padding:"6px 8px",textAlign:"right"}}>{fmt(it.precoUnitario)}/{it.unidade}</td>
                                <td style={{padding:"6px 8px",textAlign:"right"}}>{fmtN(it.quantidade,1)} {it.unidade}</td>
                                <td style={{padding:"6px 8px",textAlign:"right",fontWeight:700}}>{fmt(it.valorTotal)}</td>
                                <td style={{padding:"6px 8px",textAlign:"center"}}>
                                  <button onClick={()=>removeItemNota(idx)} style={{background:"none",border:"none",cursor:"pointer",color:"#e57373",fontSize:14}}>✕</button>
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                        </div>
                      )}

                      <div style={{background:"var(--t-bg-f5f5f5, #f5f5f5)",borderRadius:4,padding:12,marginTop:10}}>
                        <div style={{display:"flex",gap:8,flexWrap:"wrap",alignItems:"flex-end"}}>
                          <div style={{flex:"2 1 220px"}}>
                            <label style={lblSt}>Produto</label>
                            <select value={novoItemNota.produtoId} onChange={e=>setNovoItemNota(p=>({...p,produtoId:e.target.value}))} style={inpSt}>
                              <option value="">+ Novo produto (digite abaixo)</option>
                              {GRUPOS_ESTOQUE_INSUMOS.map(cat=>{
                                const prods = insumosEstoqueRecords.filter(p=>p.categoria===cat).sort((a,b)=>(a.nome||"").localeCompare(b.nome||""));
                                if (!prods.length) return null;
                                return (
                                  <optgroup key={cat} label={cat}>
                                    {prods.map(p=><option key={p.id} value={p.id}>{p.nome}</option>)}
                                  </optgroup>
                                );
                              })}
                            </select>
                          </div>
                          {!novoItemNota.produtoId && (
                            <>
                            <div style={{flex:"2 1 180px"}}>
                              <label style={lblSt}>Nome do novo produto</label>
                              <input placeholder="Ex: Glifosato 480" value={novoItemNota.produtoNovoNome} onChange={e=>setNovoItemNota(p=>({...p,produtoNovoNome:e.target.value}))} style={inpSt}/>
                            </div>
                            <div style={{flex:"1 1 130px"}}>
                              <label style={lblSt}>Categoria</label>
                              <select value={novoItemNota.categoria} onChange={e=>setNovoItemNota(p=>({...p,categoria:e.target.value}))} style={inpSt}>
                                {GRUPOS_ESTOQUE_INSUMOS.map(c=><option key={c} value={c}>{c}</option>)}
                              </select>
                            </div>
                            <div style={{flex:"1 1 90px"}}>
                              <label style={lblSt}>Unid.</label>
                              <select value={novoItemNota.unidade} onChange={e=>setNovoItemNota(p=>({...p,unidade:e.target.value}))} style={inpSt}>
                                {UNIDADES_ESTOQUE_INSUMOS.map(u=><option key={u} value={u}>{u}</option>)}
                              </select>
                            </div>
                            </>
                          )}
                          <div style={{flex:"1 1 130px"}}>
                            <label style={lblSt}>Preço unitário</label>
                            <input type="number" step="any" placeholder="R$" value={novoItemNota.precoUnitario} onChange={e=>setNovoItemNota(p=>({...p,precoUnitario:e.target.value}))} style={inpSt}/>
                          </div>
                          <div style={{flex:"1 1 110px"}}>
                            <label style={lblSt}>Quantidade</label>
                            <input type="number" step="any" value={novoItemNota.quantidade} onChange={e=>setNovoItemNota(p=>({...p,quantidade:e.target.value}))} style={inpSt}/>
                          </div>
                          <div style={{flex:"1 1 110px",fontSize:12,color:"var(--t-fg-666666, #666)"}}>Total: <strong>{fmt(precoAtualItem)}</strong></div>
                          <button onClick={addItemNota} style={{padding:"9px 18px",background:"none",border:"1px dashed #334155",color:"var(--t-fg-334155, #334155)",borderRadius:6,fontSize:12,cursor:"pointer"}}>+ Adicionar</button>
                        </div>
                      </div>

                      <div style={{marginTop:14}}>
                        <label style={lblSt}>Observação</label>
                        <input value={newNota.obs} onChange={e=>setNewNota(p=>({...p,obs:e.target.value}))} style={inpSt}/>
                      </div>

                      {notaSubmitError && <div style={{marginTop:12,color:"var(--t-fg-c62828, #c62828)",fontSize:12,fontWeight:600}}>⚠ {notaSubmitError}</div>}

                      <div style={{display:"flex",gap:10,marginTop:18}}>
                        <button onClick={()=>{setAddingNota(false);setNotaSubmitError("");}}
                          style={{padding:"12px 20px",background:"var(--t-bg-f5f5f5, #f5f5f5)",border:"none",borderRadius:4,fontSize:13,fontWeight:600,cursor:"pointer",color:"var(--t-fg-666666, #666)"}}>Cancelar</button>
                        <button onClick={submitNota}
                          style={{flex:1,padding:"12px 20px",background:"#334155",border:"none",borderRadius:4,color:"#fff",fontSize:13,fontWeight:700,cursor:"pointer"}}>✓ Salvar nota e dar entrada no estoque</button>
                      </div>
                    </div>
                  )}

                  {notasOrdenadas.length===0 && (
                    <div style={{background:"var(--t-bg-ffffff, #fff)",borderRadius:6,padding:20,textAlign:"center",color:"var(--t-fg-bbbbbb, #bbb)",fontSize:12,boxShadow:"0 1px 4px rgba(0,0,0,0.07)"}}>Nenhuma nota fiscal lançada ainda.</div>
                  )}
                  {notasOrdenadas.map(n=>{
                    const aberta = expandedNotaId===n.id;
                    return (
                      <div key={n.id} style={{background:"var(--t-bg-ffffff, #fff)",borderRadius:6,marginBottom:8,boxShadow:"0 1px 4px rgba(0,0,0,0.07)",overflow:"hidden"}}>
                        <div onClick={()=>setExpandedNotaId(id=>id===n.id?null:n.id)} style={{padding:"12px 16px",cursor:"pointer",display:"flex",justifyContent:"space-between",alignItems:"center",gap:10,flexWrap:"wrap"}}>
                          <div>
                            <div style={{fontWeight:700,color:"var(--t-fg-1a3a1a, #1a3a1a)"}}>{aberta?"▼":"▶"} {n.fornecedor} {n.numero && `· NF ${n.numero}`}</div>
                            <div style={{fontSize:11,color:"var(--t-fg-888888, #888)",marginTop:2}}>{n.data} · {(n.itens||[]).length} produto(s)</div>
                          </div>
                          <div style={{fontWeight:700,color:"var(--t-fg-1e293b, #1e293b)"}}>{fmt(n.valorTotalNota)}</div>
                        </div>
                        {aberta && (
                          <div style={{padding:"0 16px 14px"}}>
                            <div style={{overflowX:"auto"}}>
                            <table style={{width:"100%",borderCollapse:"collapse",fontSize:12}}>
                              <thead>
                                <tr style={{background:"var(--t-bg-f5f5f5, #f5f5f5)"}}>
                                  {["Produto","Preço unit.","Qtd.","Valor"].map(h=>(
                                    <th key={h} style={{padding:"6px 8px",textAlign:h==="Produto"?"left":"right",color:"var(--t-fg-888888, #888)",fontSize:10,letterSpacing:1,textTransform:"uppercase",whiteSpace:"nowrap"}}>{h}</th>
                                  ))}
                                </tr>
                              </thead>
                              <tbody>
                                {(n.itens||[]).map((it,idx)=>(
                                  <tr key={idx}>
                                    <td style={{padding:"6px 8px",fontWeight:600}}>{it.nome}</td>
                                    <td style={{padding:"6px 8px",textAlign:"right"}}>{fmt(it.precoUnitario)}/{it.unidade}</td>
                                    <td style={{padding:"6px 8px",textAlign:"right"}}>{fmtN(it.quantidade,1)} {it.unidade}</td>
                                    <td style={{padding:"6px 8px",textAlign:"right"}}>{fmt(it.valorTotal)}</td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                            </div>
                            {n.obs && <div style={{marginTop:8,fontSize:12,color:"var(--t-fg-888888, #888)",fontStyle:"italic"}}>Obs: {n.obs}</div>}
                            <button onClick={()=>{if(window.confirm("Remover esta nota? Isso não desfaz a entrada de estoque já feita."))deleteRecord(setNotasFiscaisRecords,n.id);}}
                              style={{marginTop:10,padding:"6px 12px",background:"none",border:"1px solid #e57373",color:"#e57373",borderRadius:6,fontSize:11,cursor:"pointer"}}>Remover registro</button>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              );
            })()}

            {/* ══ APLICAÇÕES ══ */}
            {insumoSubTab==="aplicacoes" && (()=>{
              const aplicacoesOrdenadas = [...aplicacoesRecords].sort((a,b)=>(b.id||"").localeCompare(a.id||""));
              const areaTotalAtual = areasRecords.filter(a=>novaAplicacao.areaIds.includes(a.id)).reduce((s,a)=>s+(a.areaHa||0),0);
              return (
                <div>
                  {aplicacaoConfirmMsg && (
                    <div style={{background:"var(--t-bg-fff3e0, #fff3e0)",border:"1px solid #ffb74d",borderRadius:6,padding:"14px 16px",marginBottom:16}}>
                      <div style={{display:"flex",justifyContent:"space-between",alignItems:"flex-start",gap:10}}>
                        <div style={{fontWeight:700,color:"var(--t-fg-e65100, #e65100)"}}>✓ Aplicação realizada — baixa dada em {aplicacaoConfirmMsg.itens.length} produto(s).</div>
                        <button onClick={()=>setAplicacaoConfirmMsg(null)} style={{background:"none",border:"none",cursor:"pointer",color:"var(--t-fg-e65100, #e65100)",fontSize:14}}>✕</button>
                      </div>
                      {aplicacaoConfirmMsg.itens.some(it=>it.faltante>0) ? (
                        <div style={{marginTop:8}}>
                          <div style={{fontSize:12,color:"var(--t-fg-c62828, #c62828)",fontWeight:700,marginBottom:4}}>⚠ Produtos insuficientes — comprar antes de aplicar:</div>
                          {aplicacaoConfirmMsg.itens.filter(it=>it.faltante>0).map(it=>(
                            <div key={it.produtoId} style={{fontSize:12,color:"var(--t-fg-c62828, #c62828)"}}>• Faltam {fmtN(it.faltante,1)} {it.unidade} de {it.nome}</div>
                          ))}
                        </div>
                      ) : <div style={{marginTop:8,fontSize:12,color:"var(--t-fg-2e7d32, #2e7d32)"}}>✓ Estoque foi suficiente para todos os produtos.</div>}
                      <div style={{marginTop:8,fontSize:13,fontWeight:700,color:"var(--t-fg-e65100, #e65100)"}}>Custo total da aplicação: {fmt(aplicacaoConfirmMsg.itens.reduce((s,it)=>s+(it.custoTotal||0),0))}</div>
                    </div>
                  )}

                  <div style={{display:"flex",marginBottom:14}}>
                    <button onClick={()=>{setAddingAplicacao(a=>!a);setAplicacaoSubmitError("");setAplicacaoFormTab("produtos");}}
                      style={{padding:"8px 16px",background:addingAplicacao?"var(--t-bg-eeeeee, #eee)":"#334155",border:"none",borderRadius:6,color:addingAplicacao?"var(--t-fg-555555, #555)":"#fff",fontSize:12,fontWeight:700,cursor:"pointer"}}>
                      {addingAplicacao ? "✕ Cancelar" : "+ Nova aplicação"}
                    </button>
                  </div>

                  {addingAplicacao && (
                    <div style={formCardSt}>
                      <div style={{fontWeight:700,fontSize:14,color:"var(--t-fg-1e293b, #1e293b)",marginBottom:14}}>Nova aplicação (planejamento)</div>

                      <div style={{display:"flex",gap:10,flexWrap:"wrap"}}>
                        <div style={{flex:"2 1 220px"}}>
                          <label style={lblSt}>Safra (opcional)</label>
                          <select value={novaAplicacao.cicloId} onChange={e=>setNovaAplicacao(p=>({...p,cicloId:e.target.value}))} style={inpSt}>
                            <option value="">Sem safra vinculada</option>
                            {ciclosRecords.map(c=><option key={c.id} value={c.id}>{c.nome}</option>)}
                          </select>
                        </div>
                        <div style={{flex:"1 1 160px"}}>
                          <label style={lblSt}>Data planejada</label>
                          <input placeholder="dd/mm/aaaa" value={novaAplicacao.dataPlanejada} onChange={e=>setNovaAplicacao(p=>({...p,dataPlanejada:e.target.value}))} style={inpSt}/>
                        </div>
                      </div>

                      <div style={{marginTop:14}}>
                        <label style={lblSt}>Áreas a aplicar</label>
                        <div style={{display:"flex",flexWrap:"wrap",gap:6,marginTop:8}}>
                          {areasRecords.map(a=>{
                            const sel = novaAplicacao.areaIds.includes(a.id);
                            return (
                              <button key={a.id} onClick={()=>toggleAreaAplicacao(a.id)}
                                style={{padding:"6px 12px",borderRadius:4,border:`1px solid ${sel?"#334155":"var(--t-bd-dddddd, #ddd)"}`,background:sel?"#334155":"var(--t-bg-ffffff, #fff)",color:sel?"#fff":"var(--t-fg-555555, #555)",fontSize:12,cursor:"pointer"}}>
                                {sel?"✓ ":""}{a.nome} ({fmtN(a.areaHa,1)} ha)
                              </button>
                            );
                          })}
                          {areasRecords.length===0 && <div style={{color:"var(--t-fg-bbbbbb, #bbb)",fontSize:12}}>Cadastre áreas primeiro, na aba "Áreas".</div>}
                        </div>
                        {areaTotalAtual>0 && <div style={{fontSize:12,color:"var(--t-fg-1e293b, #1e293b)",marginTop:8,fontWeight:600}}>Área total selecionada: {fmtN(areaTotalAtual,1)} ha</div>}
                      </div>

                      <div style={{display:"flex",gap:6,marginTop:20}}>
                        <button onClick={()=>setAplicacaoFormTab("produtos")}
                          style={{padding:"7px 14px",background:aplicacaoFormTab==="produtos"?"#334155":"var(--t-bg-ffffff, #fff)",border:`1px solid ${aplicacaoFormTab==="produtos"?"#334155":"var(--t-bd-dddddd, #ddd)"}`,borderRadius:4,color:aplicacaoFormTab==="produtos"?"#fff":"var(--t-fg-555555, #555)",fontSize:12,fontWeight:aplicacaoFormTab==="produtos"?700:400,cursor:"pointer"}}>Produtos</button>
                        <button onClick={()=>setAplicacaoFormTab("calda")}
                          style={{padding:"7px 14px",background:aplicacaoFormTab==="calda"?"#334155":"var(--t-bg-ffffff, #fff)",border:`1px solid ${aplicacaoFormTab==="calda"?"#334155":"var(--t-bd-dddddd, #ddd)"}`,borderRadius:4,color:aplicacaoFormTab==="calda"?"#fff":"var(--t-fg-555555, #555)",fontSize:12,fontWeight:aplicacaoFormTab==="calda"?700:400,cursor:"pointer"}}>Cálculo de Calda</button>
                      </div>

                      {aplicacaoFormTab==="produtos" && (<>
                      <div style={{marginTop:14,fontWeight:700,fontSize:12,color:"var(--t-fg-1e293b, #1e293b)"}}>Produtos da aplicação (mesma dose em todas as áreas selecionadas)</div>
                      {novaAplicacao.itens.length>0 && (
                        <div style={{overflowX:"auto",marginTop:8}}>
                        <table style={{width:"100%",borderCollapse:"collapse",fontSize:12}}>
                          <thead>
                            <tr style={{background:"var(--t-bg-f1f5f9, #f1f5f9)"}}>
                              {["Produto","Dose/ha","Total p/ área","Estoque atual","Situação",""].map(h=>(
                                <th key={h} style={{padding:"6px 8px",textAlign:h==="Dose/ha"||h==="Total p/ área"||h==="Estoque atual"?"right":"left",color:"var(--t-fg-1e293b, #1e293b)",fontSize:10,letterSpacing:1,textTransform:"uppercase",whiteSpace:"nowrap"}}>{h}</th>
                              ))}
                            </tr>
                          </thead>
                          <tbody>
                            {novaAplicacao.itens.map((it,idx)=>{
                              const qtdTotal = it.dose*areaTotalAtual;
                              const produtoAtual = insumosEstoqueRecords.find(p=>p.id===it.produtoId);
                              const estoqueAtual = produtoAtual ? (produtoAtual.quantidade||0) : 0;
                              const faltante = Math.max(0, qtdTotal-estoqueAtual);
                              return (
                                <tr key={idx} style={{background:idx%2===0?"var(--t-bg-ffffff, #fff)":"var(--t-bg-fafafa, #fafafa)"}}>
                                  <td style={{padding:"6px 8px",fontWeight:600}}>{it.nome}</td>
                                  <td style={{padding:"6px 8px",textAlign:"right"}}>{fmtN(it.dose,3)} {it.unidade}</td>
                                  <td style={{padding:"6px 8px",textAlign:"right",fontWeight:700}}>{fmtN(qtdTotal,1)} {it.unidade}</td>
                                  <td style={{padding:"6px 8px",textAlign:"right",color:"var(--t-fg-888888, #888)"}}>{fmtN(estoqueAtual,1)} {it.unidade}</td>
                                  <td style={{padding:"6px 8px"}}>
                                    {faltante>0
                                      ? <span style={{color:"var(--t-fg-c62828, #c62828)",fontWeight:700}}>⚠ Faltam {fmtN(faltante,1)} {it.unidade}</span>
                                      : <span style={{color:"var(--t-fg-2e7d32, #2e7d32)"}}>✓ Suficiente</span>}
                                  </td>
                                  <td style={{padding:"6px 8px",textAlign:"center"}}>
                                    <button onClick={()=>removeItemAplicacao(idx)} style={{background:"none",border:"none",cursor:"pointer",color:"#e57373",fontSize:14}}>✕</button>
                                  </td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                        </div>
                      )}

                      <div style={{display:"flex",gap:8,marginTop:10,flexWrap:"wrap",alignItems:"flex-end"}}>
                        <div style={{flex:"2 1 220px"}}>
                          <label style={lblSt}>Produto</label>
                          <select value={novoItemAplicacao.produtoId} onChange={e=>setNovoItemAplicacao(p=>({...p,produtoId:e.target.value}))} style={inpSt}>
                            <option value="">Selecione...</option>
                            {GRUPOS_ESTOQUE_INSUMOS.map(cat=>{
                              const prods = insumosEstoqueRecords.filter(p=>p.categoria===cat).sort((a,b)=>(a.nome||"").localeCompare(b.nome||""));
                              if (!prods.length) return null;
                              return (
                                <optgroup key={cat} label={cat}>
                                  {prods.map(p=><option key={p.id} value={p.id}>{p.nome} ({fmtN(p.quantidade,1)} {p.unidade} em estoque)</option>)}
                                </optgroup>
                              );
                            })}
                          </select>
                        </div>
                        <div style={{flex:"1 1 140px"}}>
                          <label style={lblSt}>Dose (por ha)</label>
                          <input type="number" step="any" placeholder="Ex: 2,5" value={novoItemAplicacao.dose} onChange={e=>setNovoItemAplicacao(p=>({...p,dose:e.target.value}))} style={inpSt}/>
                        </div>
                        <button onClick={addItemAplicacao} style={{padding:"8px 16px",background:"none",border:"1px dashed #334155",color:"var(--t-fg-334155, #334155)",borderRadius:6,fontSize:12,cursor:"pointer"}}>+ Adicionar</button>
                      </div>
                      </>)}

                      {aplicacaoFormTab==="calda" && (()=>{
                        const vazaoAtual = parseFloat(novaAplicacao.vazao)||0;
                        const capacidadeAtual = parseFloat(novaAplicacao.capacidadeTanque)||0;
                        const areaPorTanque = (vazaoAtual>0 && capacidadeAtual>0) ? capacidadeAtual/vazaoAtual : 0;
                        const numTanques = areaPorTanque>0 ? areaTotalAtual/areaPorTanque : 0;
                        const tanquesCheios = Math.floor(numTanques);
                        const sobraHa = areaPorTanque>0 ? areaTotalAtual - tanquesCheios*areaPorTanque : 0;
                        return (
                          <div style={{marginTop:14}}>
                            {areaTotalAtual<=0 && (
                              <div style={{fontSize:12,color:"var(--t-fg-c62828, #c62828)",marginBottom:10}}>⚠ Selecione ao menos uma área acima pra calcular a calda.</div>
                            )}
                            <div style={{display:"flex",gap:10,flexWrap:"wrap"}}>
                              <div style={{flex:"1 1 160px"}}>
                                <label style={lblSt}>Vazão (L/ha)</label>
                                <input type="number" step="any" placeholder="Ex: 150" value={novaAplicacao.vazao} onChange={e=>setNovaAplicacao(p=>({...p,vazao:e.target.value}))} style={inpSt}/>
                              </div>
                              <div style={{flex:"1 1 160px"}}>
                                <label style={lblSt}>Capacidade do tanque (L)</label>
                                <input type="number" step="any" placeholder="Ex: 2000" value={novaAplicacao.capacidadeTanque} onChange={e=>setNovaAplicacao(p=>({...p,capacidadeTanque:e.target.value}))} style={inpSt}/>
                              </div>
                            </div>

                            {areaPorTanque>0 && areaTotalAtual>0 && (
                              <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fit,minmax(140px,1fr))",gap:10,marginTop:14}}>
                                <div style={{background:"var(--t-bg-f1f5f9, #f1f5f9)",borderRadius:4,padding:"10px 12px"}}>
                                  <div style={{fontSize:10,color:"var(--t-fg-1e293b, #1e293b)",textTransform:"uppercase",letterSpacing:1}}>Área por tanque</div>
                                  <div style={{fontSize:16,fontWeight:800,color:"var(--t-fg-1e293b, #1e293b)"}}>{fmtN(areaPorTanque,2)} ha</div>
                                </div>
                                <div style={{background:"var(--t-bg-f1f5f9, #f1f5f9)",borderRadius:4,padding:"10px 12px"}}>
                                  <div style={{fontSize:10,color:"var(--t-fg-1e293b, #1e293b)",textTransform:"uppercase",letterSpacing:1}}>Tanques necessários</div>
                                  <div style={{fontSize:16,fontWeight:800,color:"var(--t-fg-1e293b, #1e293b)"}}>
                                    {fmtN(numTanques,2)} {sobraHa>0.001 ? `(${tanquesCheios} cheio${tanquesCheios===1?"":"s"} + ${fmtN(sobraHa,2)} ha)` : ""}
                                  </div>
                                </div>
                              </div>
                            )}

                            {novaAplicacao.itens.length===0 && (
                              <div style={{marginTop:14,fontSize:12,color:"var(--t-fg-bbbbbb, #bbb)"}}>Adicione produtos na aba "Produtos" pra ver a quantidade por tanque de cada um.</div>
                            )}
                            {novaAplicacao.itens.length>0 && areaPorTanque>0 && (
                              <div style={{overflowX:"auto",marginTop:14}}>
                              <table style={{width:"100%",borderCollapse:"collapse",fontSize:12}}>
                                <thead>
                                  <tr style={{background:"var(--t-bg-f1f5f9, #f1f5f9)"}}>
                                    {["Produto","Dose/ha","Qtd. por tanque","Qtd. total"].map(h=>(
                                      <th key={h} style={{padding:"6px 8px",textAlign:h==="Produto"?"left":"right",color:"var(--t-fg-1e293b, #1e293b)",fontSize:10,letterSpacing:1,textTransform:"uppercase",whiteSpace:"nowrap"}}>{h}</th>
                                    ))}
                                  </tr>
                                </thead>
                                <tbody>
                                  {novaAplicacao.itens.map((it,idx)=>(
                                    <tr key={idx} style={{background:idx%2===0?"var(--t-bg-ffffff, #fff)":"var(--t-bg-fafafa, #fafafa)"}}>
                                      <td style={{padding:"6px 8px",fontWeight:600}}>{it.nome}</td>
                                      <td style={{padding:"6px 8px",textAlign:"right"}}>{fmtN(it.dose,3)} {it.unidade}</td>
                                      <td style={{padding:"6px 8px",textAlign:"right",fontWeight:700,color:"var(--t-fg-1e293b, #1e293b)"}}>{fmtN(it.dose*areaPorTanque,3)} {it.unidade}</td>
                                      <td style={{padding:"6px 8px",textAlign:"right",color:"var(--t-fg-888888, #888)"}}>{fmtN(it.dose*areaTotalAtual,1)} {it.unidade}</td>
                                    </tr>
                                  ))}
                                </tbody>
                              </table>
                              </div>
                            )}
                          </div>
                        );
                      })()}

                      <div style={{marginTop:16}}>
                        <label style={lblSt}>Observação</label>
                        <input value={novaAplicacao.obs} onChange={e=>setNovaAplicacao(p=>({...p,obs:e.target.value}))} style={inpSt}/>
                      </div>

                      {aplicacaoSubmitError && <div style={{marginTop:12,color:"var(--t-fg-c62828, #c62828)",fontSize:12,fontWeight:600}}>⚠ {aplicacaoSubmitError}</div>}

                      <div style={{display:"flex",gap:10,marginTop:18}}>
                        <button onClick={resetFormAplicacao}
                          style={{padding:"12px 20px",background:"var(--t-bg-f5f5f5, #f5f5f5)",border:"none",borderRadius:4,fontSize:13,fontWeight:600,cursor:"pointer",color:"var(--t-fg-666666, #666)"}}>Cancelar</button>
                        <button onClick={salvarAplicacaoPlanejada}
                          style={{flex:1,padding:"12px 20px",background:"#334155",border:"none",borderRadius:4,color:"#fff",fontSize:13,fontWeight:700,cursor:"pointer"}}>
                          Salvar como Planejado
                        </button>
                      </div>
                    </div>
                  )}

                  {realizandoAplicacaoId && (()=>{
                    const ap = aplicacoesRecords.find(a=>a.id===realizandoAplicacaoId);
                    if (!ap) return null;
                    return (
                      <div style={{position:"fixed",inset:0,background:"rgba(0,0,0,0.5)",display:"flex",alignItems:"center",justifyContent:"center",zIndex:1000,padding:20}}>
                        <div style={{background:"var(--t-bg-ffffff, #fff)",borderRadius:14,padding:28,width:380,boxShadow:"0 24px 80px rgba(0,0,0,0.3)"}}>
                          <div style={{fontSize:16,fontWeight:800,color:"var(--t-fg-1a3a1a, #1a3a1a)",marginBottom:6}}>✓ Realizar aplicação</div>
                          <div style={{fontSize:12,color:"var(--t-fg-666666, #666)",marginBottom:16}}>{(ap.areaNomes||[]).join(", ")} — {fmtN(ap.areaTotalHa,1)} ha. Isso vai dar baixa nos produtos e calcular o custo.</div>
                          <label style={lblSt}>Data de realização</label>
                          <input placeholder="dd/mm/aaaa" value={dataRealizarInput} onChange={e=>setDataRealizarInput(e.target.value)} style={inpSt}/>
                          <div style={{display:"flex",gap:10,marginTop:20}}>
                            <button onClick={()=>setRealizandoAplicacaoId(null)} style={{flex:1,padding:"11px",background:"var(--t-bg-f5f5f5, #f5f5f5)",border:"none",borderRadius:4,fontSize:13,fontWeight:600,cursor:"pointer",color:"var(--t-fg-666666, #666)"}}>Cancelar</button>
                            <button onClick={confirmarRealizarAplicacao} style={{flex:1,padding:"11px",background:"#2e7d32",border:"none",borderRadius:4,color:"#fff",fontSize:13,fontWeight:700,cursor:"pointer"}}>Confirmar</button>
                          </div>
                        </div>
                      </div>
                    );
                  })()}

                  {aplicacoesOrdenadas.length===0 && (
                    <div style={{background:"var(--t-bg-ffffff, #fff)",borderRadius:6,padding:20,textAlign:"center",color:"var(--t-fg-bbbbbb, #bbb)",fontSize:12,boxShadow:"0 1px 4px rgba(0,0,0,0.07)"}}>Nenhuma aplicação cadastrada ainda.</div>
                  )}
                  {aplicacoesOrdenadas.map(ap=>{
                    const aberta = expandedAplicacaoId===ap.id;
                    const realizado = ap.status==="Realizado";
                    const custoTotalAp = realizado ? (ap.itens||[]).reduce((s,it)=>s+(it.custoTotal||0),0) : 0;
                    const temFaltante = realizado && (ap.itens||[]).some(it=>it.faltante>0);
                    const ciclo = ciclosRecords.find(c=>c.id===ap.cicloId);
                    return (
                      <div key={ap.id} style={{background:"var(--t-bg-ffffff, #fff)",borderRadius:6,marginBottom:8,boxShadow:"0 1px 4px rgba(0,0,0,0.07)",overflow:"hidden"}}>
                        <div onClick={()=>setExpandedAplicacaoId(id=>id===ap.id?null:ap.id)} style={{padding:"12px 16px",cursor:"pointer",display:"flex",justifyContent:"space-between",alignItems:"center",gap:10,flexWrap:"wrap"}}>
                          <div>
                            <div style={{fontWeight:700,color:"var(--t-fg-1a3a1a, #1a3a1a)"}}>{aberta?"▼":"▶"} {(ap.areaNomes||[]).join(", ")||"Área sem nome"}</div>
                            <div style={{fontSize:11,color:"var(--t-fg-888888, #888)",marginTop:2}}>
                              {ciclo && `${ciclo.nome} · `}{fmtN(ap.areaTotalHa,1)} ha · Planejado: {ap.dataPlanejada}{ap.dataRealizada && ` · Realizado: ${ap.dataRealizada}`} · {(ap.itens||[]).length} produto(s)
                            </div>
                          </div>
                          <div style={{display:"flex",gap:8,alignItems:"center"}}>
                            {temFaltante && <span style={{color:"var(--t-fg-c62828, #c62828)",fontSize:11,fontWeight:700}}>⚠ Faltou produto</span>}
                            {realizado && <span style={{fontSize:12,fontWeight:700,color:"var(--t-fg-1e293b, #1e293b)"}}>{fmt(custoTotalAp)}</span>}
                            <span style={{padding:"3px 10px",borderRadius:4,fontSize:10,fontWeight:700,background:realizado?"var(--t-bg-e8f5e9, #e8f5e9)":"var(--t-bg-fff3e0, #fff3e0)",color:realizado?"var(--t-fg-2e7d32, #2e7d32)":"var(--t-fg-e65100, #e65100)"}}>{ap.status}</span>
                          </div>
                        </div>
                        {aberta && (
                          <div style={{padding:"0 16px 14px"}}>
                            {ap.areaPorTanqueHa>0 && (
                              <div style={{fontSize:12,color:"var(--t-fg-1e293b, #1e293b)",marginBottom:8}}>
                                Calda: {fmtN(ap.vazao,0)} L/ha · tanque de {fmtN(ap.capacidadeTanque,0)} L → {fmtN(ap.areaPorTanqueHa,2)} ha/tanque · {fmtN(ap.areaTotalHa/ap.areaPorTanqueHa,2)} tanques necessários
                              </div>
                            )}
                            <div style={{overflowX:"auto"}}>
                            <table style={{width:"100%",borderCollapse:"collapse",fontSize:12}}>
                              <thead>
                                <tr style={{background:"var(--t-bg-f5f5f5, #f5f5f5)"}}>
                                  {["Produto","Dose/ha",...(ap.areaPorTanqueHa>0?["Qtd./tanque"]:[]),"Qtd. total",...(realizado?["Custo unit.","Custo total","Faltou"]:[])].map(h=>(
                                    <th key={h} style={{padding:"6px 8px",textAlign:h==="Produto"?"left":"right",color:"var(--t-fg-888888, #888)",fontSize:10,letterSpacing:1,textTransform:"uppercase",whiteSpace:"nowrap"}}>{h}</th>
                                  ))}
                                </tr>
                              </thead>
                              <tbody>
                                {(ap.itens||[]).map((it,idx)=>(
                                  <tr key={idx}>
                                    <td style={{padding:"6px 8px",fontWeight:600}}>{it.nome}</td>
                                    <td style={{padding:"6px 8px",textAlign:"right"}}>{fmtN(it.dose,3)} {it.unidade}</td>
                                    {ap.areaPorTanqueHa>0 && <td style={{padding:"6px 8px",textAlign:"right",color:"var(--t-fg-1e293b, #1e293b)",fontWeight:700}}>{it.qtdPorTanque!=null?`${fmtN(it.qtdPorTanque,3)} ${it.unidade}`:"—"}</td>}
                                    <td style={{padding:"6px 8px",textAlign:"right"}}>{fmtN(it.qtdTotal,1)} {it.unidade}</td>
                                    {realizado && <>
                                      <td style={{padding:"6px 8px",textAlign:"right",color:"var(--t-fg-888888, #888)"}}>{fmt(it.custoUnitario)}</td>
                                      <td style={{padding:"6px 8px",textAlign:"right",fontWeight:700}}>{fmt(it.custoTotal)}</td>
                                      <td style={{padding:"6px 8px",textAlign:"right",color:it.faltante>0?"var(--t-fg-c62828, #c62828)":"var(--t-fg-2e7d32, #2e7d32)",fontWeight:it.faltante>0?700:400}}>{it.faltante>0?`${fmtN(it.faltante,1)} ${it.unidade}`:"—"}</td>
                                    </>}
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                            </div>
                            {ap.obs && <div style={{marginTop:8,fontSize:12,color:"var(--t-fg-888888, #888)",fontStyle:"italic"}}>Obs: {ap.obs}</div>}
                            <div style={{display:"flex",gap:8,marginTop:10,flexWrap:"wrap"}}>
                              {!realizado && (
                                <button onClick={()=>iniciarRealizarAplicacao(ap.id)} style={{padding:"7px 14px",background:"#2e7d32",border:"none",color:"#fff",borderRadius:6,fontSize:11,fontWeight:700,cursor:"pointer"}}>✓ Realizar aplicação</button>
                              )}
                              <button onClick={()=>imprimirAplicacao(ap.id)} style={{padding:"7px 14px",background:"none",border:"1px solid #334155",color:"var(--t-fg-334155, #334155)",borderRadius:6,fontSize:11,cursor:"pointer"}}>Gerar PDF</button>
                              <button onClick={()=>{if(window.confirm(realizado?"Remover este registro? Isso não devolve o estoque baixado.":"Remover esta aplicação planejada?"))deleteRecord(setAplicacoesRecords,ap.id);}}
                                style={{padding:"7px 14px",background:"none",border:"1px solid #e57373",color:"#e57373",borderRadius:6,fontSize:11,cursor:"pointer"}}>Remover</button>
                            </div>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              );
            })()}

            {/* ══ CUSTOS ══ */}
            {insumoSubTab==="custos" && (()=>{
              const aplicacoesRealizadas = aplicacoesRecords.filter(a=>a.status==="Realizado");
              const custoTotalGeral = aplicacoesRealizadas.reduce((s,a)=>s+(a.itens||[]).reduce((s2,it)=>s2+(it.custoTotal||0),0),0);

              const custoPorCategoria = {};
              aplicacoesRealizadas.forEach(a=>(a.itens||[]).forEach(it=>{
                custoPorCategoria[it.categoria] = (custoPorCategoria[it.categoria]||0) + (it.custoTotal||0);
              }));

              const custoPorArea = {};
              aplicacoesRealizadas.forEach(a=>{
                const areaTotal = a.areaTotalHa||0;
                const custoAplicacao = (a.itens||[]).reduce((s,it)=>s+(it.custoTotal||0),0);
                if (areaTotal<=0 || !(a.areaIds||[]).length) return;
                a.areaIds.forEach(areaId=>{
                  const area = areasRecords.find(x=>x.id===areaId);
                  const areaHa = area ? (area.areaHa||0) : (areaTotal/a.areaIds.length);
                  const proporcao = areaHa/areaTotal;
                  custoPorArea[areaId] = (custoPorArea[areaId]||0) + custoAplicacao*proporcao;
                });
              });
              const linhasPorArea = Object.entries(custoPorArea).map(([areaId,custo])=>{
                const area = areasRecords.find(a=>a.id===areaId);
                return { areaId, nome: area?area.nome:"Área removida", areaHa: area?area.areaHa:0, custo };
              }).sort((a,b)=>b.custo-a.custo);

              return (
                <div>
                  <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fit,minmax(160px,1fr))",gap:12,marginBottom:20}}>
                    <div style={cardSt}><div style={{fontSize:11,color:"var(--t-fg-888888, #888)"}}>Aplicações realizadas</div><div style={{fontSize:18,fontWeight:800,color:"var(--t-fg-334155, #334155)"}}>{aplicacoesRealizadas.length}</div></div>
                    <div style={cardSt}><div style={{fontSize:11,color:"var(--t-fg-888888, #888)"}}>Custo total</div><div style={{fontSize:18,fontWeight:800,color:"var(--t-fg-334155, #334155)"}}>{fmt(custoTotalGeral)}</div></div>
                  </div>

                  <div style={{fontSize:13,fontWeight:700,color:"var(--t-fg-1e293b, #1e293b)",marginBottom:10}}>Custo por categoria</div>
                  <div style={{background:"var(--t-bg-ffffff, #fff)",borderRadius:6,overflow:"hidden",boxShadow:"0 1px 4px rgba(0,0,0,0.07)",marginBottom:20}}>
                    <div style={{overflowX:"auto"}}>
                    <table style={{width:"100%",borderCollapse:"collapse",fontSize:12}}>
                      <thead>
                        <tr style={{background:"var(--t-bg-f1f5f9, #f1f5f9)"}}>
                          <th style={{padding:"7px 9px",textAlign:"left",color:"var(--t-fg-1e293b, #1e293b)",fontSize:10,letterSpacing:1,textTransform:"uppercase"}}>Categoria</th>
                          <th style={{padding:"7px 9px",textAlign:"right",color:"var(--t-fg-1e293b, #1e293b)",fontSize:10,letterSpacing:1,textTransform:"uppercase"}}>Custo</th>
                          <th style={{padding:"7px 9px",textAlign:"right",color:"var(--t-fg-1e293b, #1e293b)",fontSize:10,letterSpacing:1,textTransform:"uppercase"}}>% do total</th>
                        </tr>
                      </thead>
                      <tbody>
                        {GRUPOS_ESTOQUE_INSUMOS.filter(cat=>custoPorCategoria[cat]).map(cat=>(
                          <tr key={cat}>
                            <td style={{padding:"6px 9px"}}>
                              <span style={{padding:"2px 8px",borderRadius:3,fontSize:10,fontWeight:600,color:tc(COR_GRUPO_ESTOQUE[cat],"fg"),background:tc(COR_GRUPO_BG[cat],"bg"),border:`1px solid ${COR_GRUPO_ESTOQUE[cat]}33`}}>{cat}</span>
                            </td>
                            <td style={{padding:"6px 9px",textAlign:"right",fontWeight:700}}>{fmt(custoPorCategoria[cat])}</td>
                            <td style={{padding:"6px 9px",textAlign:"right",color:"var(--t-fg-888888, #888)"}}>{custoTotalGeral>0?fmtN(custoPorCategoria[cat]/custoTotalGeral*100,1):0}%</td>
                          </tr>
                        ))}
                        {Object.keys(custoPorCategoria).length===0 && (
                          <tr><td colSpan={3} style={{padding:"20px",textAlign:"center",color:"var(--t-fg-bbbbbb, #bbb)",fontSize:12}}>Nenhuma aplicação realizada ainda.</td></tr>
                        )}
                      </tbody>
                    </table>
                    </div>
                  </div>

                  <div style={{fontSize:13,fontWeight:700,color:"var(--t-fg-1e293b, #1e293b)",marginBottom:10}}>Custo por área</div>
                  <div style={{background:"var(--t-bg-ffffff, #fff)",borderRadius:6,overflow:"hidden",boxShadow:"0 1px 4px rgba(0,0,0,0.07)"}}>
                    <div style={{overflowX:"auto"}}>
                    <table style={{width:"100%",borderCollapse:"collapse",fontSize:12}}>
                      <thead>
                        <tr style={{background:"var(--t-bg-f1f5f9, #f1f5f9)"}}>
                          {["Área","Ha","Custo total","Custo/ha"].map(h=>(
                            <th key={h} style={{padding:"7px 9px",textAlign:h==="Área"?"left":"right",color:"var(--t-fg-1e293b, #1e293b)",fontSize:10,letterSpacing:1,textTransform:"uppercase"}}>{h}</th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {linhasPorArea.map(l=>(
                          <tr key={l.areaId}>
                            <td style={{padding:"6px 9px",fontWeight:600}}>{l.nome}</td>
                            <td style={{padding:"6px 9px",textAlign:"right",color:"var(--t-fg-888888, #888)"}}>{fmtN(l.areaHa,1)}</td>
                            <td style={{padding:"6px 9px",textAlign:"right",fontWeight:700}}>{fmt(l.custo)}</td>
                            <td style={{padding:"6px 9px",textAlign:"right",color:"var(--t-fg-888888, #888)"}}>{l.areaHa>0?fmt(l.custo/l.areaHa):"—"}</td>
                          </tr>
                        ))}
                        {linhasPorArea.length===0 && (
                          <tr><td colSpan={4} style={{padding:"20px",textAlign:"center",color:"var(--t-fg-bbbbbb, #bbb)",fontSize:12}}>Nenhuma aplicação realizada ainda.</td></tr>
                        )}
                      </tbody>
                    </table>
                    </div>
                  </div>
                </div>
              );
            })()}
          </div>
        );
      })()}

      {/* ══════════════════════════════════════════════════════
          COTAÇÃO
      ══════════════════════════════════════════════════════ */}
      {appView.startsWith("cot_") && (()=>{
        const allPrices = getCotData(cotContext);
        const produtos = getProdutos(cotContext);
        const fornecedores = getFornecedores(cotContext);
        const categorias = [...new Set(produtos.map(p=>p.categoria))];
        const tipoLabel = cotContext?.tipo==="adub" ? "Adubação" : cotContext?.tipo==="sem" ? "Sementes" : "Insumos";
        const safraLabel = cotContext?.safra==="verao" ? "Verão" : "Inverno";
        const isAdub = cotContext?.tipo==="adub";
        const isSem = cotContext?.tipo==="sem";
        const isIns = cotContext?.tipo==="ins";
        const isEditableList = isAdub || isSem || isIns;
        const unitOptions = isAdub ? ["TN","KG"] : isSem ? ["bag","sc"] : isIns ? ["L","KG","doses"] : [];

        if (cotScreen==="login") return (
          <div style={{display:"flex",alignItems:"center",justifyContent:"center",minHeight:"calc(100vh - 52px)"}}>
            <div style={{width:420,background:"#111d35",borderRadius:16,padding:"40px",boxShadow:"0 24px 80px rgba(0,0,0,0.6)",border:"1px solid #1e3a5f"}}>
              <div style={{textAlign:"center",marginBottom:28}}>
                <div style={{fontSize:12,letterSpacing:5,color:"#4a9eff",textTransform:"uppercase",marginBottom:10}}>GC Agro · {safraLabel}</div>
                <div style={{fontSize:24,fontWeight:700,color:"#e8f4fd"}}>Cotação {tipoLabel}</div>
                <div style={{fontSize:12,color:"var(--t-fg-5a7a9a, #5a7a9a)",marginTop:6}}>{produtos.length} produtos · {safraAtiva}</div>
              </div>
              <input value={loginInput} onChange={e=>{setLoginInput(e.target.value);setLoginError("");}}
                onKeyDown={e=>e.key==="Enter"&&handleCotLogin()} placeholder="Seu nome ou senha admin"
                style={{width:"100%",padding:"13px 15px",background:"#0d1e36",border:"1px solid #1e3a5f",borderRadius:8,color:"#e8f4fd",fontSize:14,outline:"none",boxSizing:"border-box",marginBottom:loginError?8:16}}/>
              {loginError&&<div style={{color:"#ff6b6b",fontSize:12,marginBottom:12}}>{loginError}</div>}
              <button onClick={handleCotLogin} style={{width:"100%",padding:"13px",background:"linear-gradient(135deg,#1565C0,#0d47a1)",border:"none",borderRadius:8,color:"#fff",fontSize:14,fontWeight:700,cursor:"pointer"}}>Entrar</button>
              <div style={{marginTop:20,padding:14,background:"#0d1e36",borderRadius:8,border:"1px solid #1e3a5f"}}>
                <div style={{fontSize:10,color:"var(--t-fg-5a7a9a, #5a7a9a)",marginBottom:7,textTransform:"uppercase",letterSpacing:1}}>Fornecedores</div>
                <div style={{display:"flex",flexWrap:"wrap",gap:5}}>
                  {fornecedores.map((f,i)=>(
                    <span key={i} onClick={()=>{setLoginInput(f.nome);setLoginError("");}}
                      style={{padding:"3px 9px",background:FORN_COLORS[i%8]+"33",border:`1px solid ${FORN_COLORS[i%8]}66`,borderRadius:20,color:FORN_COLORS[i%8],fontSize:10,cursor:"pointer"}}>{f.nome}</span>
                  ))}
                </div>
              </div>
            </div>
          </div>
        );

        if (cotScreen==="fornecedor") {
          const color = FORN_COLORS[cotRole.idx%8];
          const fCat = fornCatFilter, setFCat = setFornCatFilter;
          const vencLabels = getVencLabels(cotContext);
          const vencAtivos = getVencAtivos(cotContext);
          const vencsAtivos = ["v1","v2"].filter(vk=>vencAtivos[vk]);
          const filled = Object.values(myPrices).filter(v=>v&&(v.v1>0||v.v2>0)).length;
          return (
            <div style={{color:"#e8f4fd"}}>
              <div style={{background:"#111d35",borderBottom:"1px solid #1e3a5f",padding:"10px 20px",display:"flex",alignItems:"center",justifyContent:"space-between",flexWrap:"wrap",gap:8}}>
                <div>
                  <div style={{fontSize:10,color:"#4a9eff",letterSpacing:3,textTransform:"uppercase"}}>Cotação {tipoLabel} · {safraLabel}</div>
                  <div style={{fontSize:15,fontWeight:700,color:"#e8f4fd"}}>Fornecedor: <span style={{color}}>{cotRole.name}</span></div>
                </div>
                <div style={{display:"flex",alignItems:"center",gap:10}}>
                  <SyncBadge/>
                  <span style={{fontSize:11,color:"var(--t-fg-5a7a9a, #5a7a9a)"}}>{filled}/{produtos.length} preenchidos</span>
                  <button onClick={handleCotSave} style={{padding:"9px 20px",background:cotSaved?"#2e7d32":"linear-gradient(135deg,#1565C0,#0d47a1)",border:"none",borderRadius:7,color:"#fff",fontSize:12,fontWeight:700,cursor:"pointer"}}>
                    {cotSaved?"✓ Salvo!":"Salvar"}
                  </button>
                  <button onClick={handleCotLogout} style={{padding:"9px 14px",background:"transparent",border:"1px solid #1e3a5f",borderRadius:7,color:"var(--t-fg-5a7a9a, #5a7a9a)",fontSize:11,cursor:"pointer"}}>Sair</button>
                </div>
              </div>
              <div style={{margin:"12px 20px 0",padding:"10px 14px",background:"#0d2040",borderLeft:`3px solid ${color}`,borderRadius:4,fontSize:11,color:"#7a9ab8"}}>
                ⚠ Preencha apenas o preço unitário (R$). Os preços dos outros fornecedores são invisíveis para você.
              </div>
              <div style={{padding:"10px 20px 0",display:"flex",gap:6,flexWrap:"wrap"}}>
                {["Todas",...categorias].map(cat=>(
                  <button key={cat} onClick={()=>setFCat(cat)} style={{padding:"5px 12px",background:fCat===cat?color:"#111d35",border:`1px solid ${fCat===cat?color:"#1e3a5f"}`,borderRadius:18,color:fCat===cat?"#fff":"#7a9ab8",fontSize:11,cursor:"pointer"}}>{cat}</button>
                ))}
              </div>
              <div style={{padding:"12px 20px 40px"}}>
                {categorias.filter(cat=>fCat==="Todas"||cat===fCat).map(cat=>{
                  const prods = produtos.filter(p=>p.categoria===cat);
                  if (!prods.length) return null;
                  const showIA = isIns && CAT_IA.has(cat);
                  return (
                    <div key={cat} style={{marginBottom:20}}>
                      <div style={{fontSize:10,letterSpacing:3,color,textTransform:"uppercase",marginBottom:8,paddingBottom:5,borderBottom:`1px solid ${color}33`}}>{cat}</div>
                      <div style={{display:"grid",gridTemplateColumns:`1fr 130px 150px 60px 100px ${showIA?"80px ":""}${vencsAtivos.map(()=>"140px").join(" ")}`,gap:1,background:"#1e3a5f22"}}>
                        {["Produto","Seu produto (nome comercial)","Observação (ex: dose do seu produto)","Unid.","Qtd. Total",...(showIA?["I.A."]:[]),...vencsAtivos.map(vk=>`Preço (${vencLabels[vk]})`)].map((h,hi)=>(
                          <div key={hi} style={{padding:"7px 10px",background:"#111d35",fontSize:10,color:"var(--t-fg-5a7a9a, #5a7a9a)",letterSpacing:1,textTransform:"uppercase"}}>{h}</div>
                        ))}
                        {prods.map((p,i)=>{
                          const key=p.nome.toLowerCase();
                          const entry=myPrices[key]||{};
                          const bg=i%2===0?"#0d1e36":"#0f2240";
                          return (
                            <React.Fragment key={key}>
                              <div style={{padding:"9px 10px",background:bg,fontSize:12,color:"#d0e8ff"}}>{p.nome}</div>
                              <div style={{padding:"5px 7px",background:bg}}>
                                <input value={entry.nomeComercial||""} placeholder="ex: nome que você vende"
                                  onChange={e=>setMyPrices(prev=>({...prev,[key]:{...(prev[key]||{}),nomeComercial:e.target.value}}))}
                                  style={{width:"100%",padding:"5px 9px",background:"#0a1628",border:`1px solid ${color}44`,borderRadius:5,color:"#e8f4fd",fontSize:11,outline:"none",boxSizing:"border-box"}}/>
                              </div>
                              <div style={{padding:"5px 7px",background:bg}}>
                                <input value={entry.obs||""} placeholder="ex: dose 0,5 L/ha"
                                  onChange={e=>setMyPrices(prev=>({...prev,[key]:{...(prev[key]||{}),obs:e.target.value}}))}
                                  style={{width:"100%",padding:"5px 9px",background:"#0a1628",border:`1px solid ${color}44`,borderRadius:5,color:"#e8f4fd",fontSize:11,outline:"none",boxSizing:"border-box"}}/>
                              </div>
                              <div style={{padding:"9px 10px",background:bg,fontSize:11,color:"var(--t-fg-5a7a9a, #5a7a9a)",textAlign:"center"}}>{p.unidade}</div>
                              <div style={{padding:"9px 10px",background:bg,fontSize:11,color:"#7a9ab8",textAlign:"right"}}>{fmtQtd(p.qtd_total)}</div>
                              {showIA && <div style={{padding:"9px 10px",background:bg,fontSize:10,color:"var(--t-fg-5a7a9a, #5a7a9a)"}}>{p.ingrediente_ativo||"—"}</div>}
                              {vencsAtivos.map(vk=>{
                                const val = entry[vk]!==undefined?entry[vk]:"";
                                return (
                                  <div key={vk} style={{padding:"5px 7px",background:bg}}>
                                    <input type="number" step="0.01" min="0" value={val}
                                      onChange={e=>setMyPrices(prev=>({...prev,[key]:{...(prev[key]||{}),[vk]:e.target.value===""?"":parseFloat(e.target.value)}}))}
                                      placeholder="0,00"
                                      style={{width:"100%",padding:"5px 9px",background:val>0?"#0d2a4a":"#0a1628",border:`1px solid ${val>0?color+"88":"#1e3a5f"}`,borderRadius:5,color:val>0?"#e8f4fd":"var(--t-fg-5a7a9a, #5a7a9a)",fontSize:12,outline:"none",boxSizing:"border-box",textAlign:"right"}}/>
                                  </div>
                                );
                              })}
                            </React.Fragment>
                          );
                        })}
                      </div>
                    </div>
                  );
                })}
                <div style={{display:"flex",justifyContent:"flex-end",marginTop:14}}>
                  <button onClick={handleCotSave} style={{padding:"12px 32px",background:cotSaved?"#2e7d32":"linear-gradient(135deg,#1565C0,#0d47a1)",border:"none",borderRadius:8,color:"#fff",fontSize:14,fontWeight:700,cursor:"pointer"}}>
                    {cotSaved?"✓ Cotação Enviada!":"Salvar Cotação"}
                  </button>
                </div>
              </div>
            </div>
          );
        }

        if (cotScreen==="admin") {
          const vencLabels = getVencLabels(cotContext);
          const vencAtivos = getVencAtivos(cotContext);
          const vencsAtivos = ["v1","v2"].filter(vk=>vencAtivos[vk]);
          const updateEditableField = isIns ? updateInsumoField : isSem ? updateSementeField : updateAduboField;
          const deleteEditableRow = isIns ? deleteInsumoRow : isSem ? deleteSementeRow : deleteAduboRow;
          const recKeyPrefix = isIns ? "insumo|" : isSem ? "semente|" : "adubo|";
          const totalRef2 = produtos.reduce((s,p)=>s+p.qtd_total*p.preco_ref,0);
          const totalPorForn = fornecedores.map(f=>{
            const pr=allPrices[f.nome]||{};let t=0;
            produtos.forEach(p=>{
              const entry=pr[p.nome.toLowerCase()]||{};
              const vals=vencsAtivos.map(vk=>entry[vk]).filter(v=>v>0);
              if (vals.length) t += Math.min(...vals)*p.qtd_total;
            });
            return t;
          });
          // Pares de produtos com nome igual ou parecido, na lista atual. Dois casos:
          //  - CHAVE IGUAL ("Sulfato de Magnésio" x "Sulfato de Magnesio"): chaveProduto já trata
          //    como o mesmo produto — nomesParecidos não pega esse caso porque foi feito pra nomes
          //    DIFERENTES que parecem o mesmo, e descarta quando a chave é idêntica. Se ainda assim
          //    aparecem como duas linhas (dado de antes desta correção, ou digitado à mão nos dois
          //    jeitos antes do dedup existir), o app aponta pra juntar.
          //  - NOME PARECIDO, chave diferente ("Tricho" x "Tricho N"): chaveProduto trata como
          //    produtos diferentes DE PROPÓSITO (juntar sozinho seria arriscado); aqui só avisa.
          const chavesLista = produtos.map(p=>chaveProduto(p.nome));
          const paresParecidos = [];
          if (isEditableList) {
            for (let i=0;i<produtos.length;i++) {
              for (let j=i+1;j<produtos.length;j++) {
                const ka = chavesLista[i], kb = chavesLista[j];
                const parecido = ka===kb || mesmoProdutoQuaseIgual(ka,kb) || nomeComecaComOOutro(ka,kb)
                  || similaridadeNomes(ka,kb) >= LIMIAR_MESMA_IA;
                if (parecido) paresParecidos.push([produtos[i], produtos[j]]);
              }
            }
          }
          const filtProds = produtos.filter(p=>filterCat==="Todas"||p.categoria===filterCat);
          // Exporta a lista de cotação (filtrada pela categoria atual) como planilha .xlsx, com
          // colunas em branco pra quem cota preencher (ex: grupo de compras) — fluxo alternativo
          // ao "cada fornecedor cota online aqui dentro", que continua existindo do lado.
          //
          // A planilha vai pro grupo de compras preencher e volta pra ser importada, então ela é
          // as duas coisas ao mesmo tempo: um documento que alguém de fora abre e entende, e um
          // arquivo que a importação lê de volta. Daí as duas decisões centrais:
          //  - o visual é feito com estilo de célula de verdade (a biblioteca xlsx-js-style, que é
          //    o SheetJS com escrita de cor/negrito/borda): cabeçalho colorido, colunas a preencher
          //    em amarelo, zebra nas linhas, largura e formato de número. Quem recebe vê onde
          //    escrever sem precisar de e-mail explicando.
          //  - o cabeçalho da tabela NÃO fica na primeira linha, porque tem título e instrução em
          //    cima. Quem lê de volta é acharLinhaCabecalho, que procura a primeira linha com duas
          //    ou mais células preenchidas — por isso título, subtítulo e instrução são células
          //    MESCLADAS: contam como uma só e não confundem a busca.
          function exportarCotacaoPlanilha() {
            const linhasOrdenadas = [...filtProds].sort((a,b)=>
              a.categoria.localeCompare(b.categoria) || a.nome.localeCompare(b.nome));
            // Só o que o grupo de compras precisa ver e preencher. Preço de referência fora de
            // propósito: é o preço do ano anterior, e mandar junto entrega a nossa base de
            // negociação. Ingrediente ativo e categoria só serviam pra conferência interna.
            const COLS = ["Produto","Unidade","Quantidade","Preço Fechado","Fornecedor","Vencimento","Obs"];
            const PRIMEIRA_A_PREENCHER = 3;   // de "Preço Fechado" em diante é o grupo que escreve
            const titulo = `GC AGRO — COTAÇÃO DE ${String(tipoLabel).toUpperCase()}`;
            const subtitulo = `${safraLabel} · Safra ${safraAtiva} · ${linhasOrdenadas.length} produto(s) · gerada em ${new Date().toLocaleDateString("pt-BR")}`;
            const instrucao = "Preencha as colunas em AMARELO: Preço Fechado, Fornecedor, Vencimento e Obs. Não altere Produto, Unidade e Quantidade — é por eles que a planilha é reconhecida na volta.";

            const aoa = [[titulo],[subtitulo],[instrucao],[],COLS,
              ...linhasOrdenadas.map(p => [p.nome, p.unidade, p.qtd_total, "", "", "", ""])];
            const ws = XLSX.utils.aoa_to_sheet(aoa);
            const LIN_CAB = 4;                 // 0-based: título, subtítulo, instrução, linha vazia
            const ultima = LIN_CAB + linhasOrdenadas.length;
            const cel = (r,c) => XLSX.utils.encode_cell({r,c});
            const garantir = (r,c) => { const k = cel(r,c); if (!ws[k]) ws[k] = {t:"s",v:""}; return ws[k]; };

            ws["!merges"] = [0,1,2].map(r => ({ s:{r,c:0}, e:{r,c:COLS.length-1} }));
            ws["!cols"] = [{wch:38},{wch:10},{wch:13},{wch:15},{wch:24},{wch:14},{wch:30}];
            ws["!rows"] = [{hpt:26},{hpt:17},{hpt:30},{hpt:6},{hpt:22}];
            ws["!autofilter"] = { ref:`${cel(LIN_CAB,0)}:${cel(ultima,COLS.length-1)}` };

            ws[cel(0,0)].s = { fill:{patternType:"solid",fgColor:{rgb:XLS_VERDE_ESC}},
              font:{bold:true,sz:15,color:{rgb:"FFFFFF"}},
              alignment:{horizontal:"center",vertical:"center"} };
            ws[cel(1,0)].s = { fill:{patternType:"solid",fgColor:{rgb:XLS_VERDE}},
              font:{sz:10,color:{rgb:"D7EBD9"}},
              alignment:{horizontal:"center",vertical:"center"} };
            ws[cel(2,0)].s = { fill:{patternType:"solid",fgColor:{rgb:XLS_AMARELO}},
              font:{sz:10,italic:true,color:{rgb:"7A5B00"}}, border:xlsBordas(),
              alignment:{horizontal:"center",vertical:"center",wrapText:true} };
            COLS.forEach((_,c) => {
              ws[cel(LIN_CAB,c)].s = { fill:{patternType:"solid",fgColor:{rgb:XLS_VERDE}},
                font:{bold:true,sz:11,color:{rgb:"FFFFFF"}}, border:xlsBordas(),
                alignment:{horizontal:"center",vertical:"center",wrapText:true} };
            });
            linhasOrdenadas.forEach((_,i) => {
              const r = LIN_CAB + 1 + i;
              const zebra = i % 2 ? "F7F9F7" : "FFFFFF";
              COLS.forEach((_,c) => {
                const cl = garantir(r,c);
                const aPreencher = c >= PRIMEIRA_A_PREENCHER;
                cl.s = { fill:{patternType:"solid",fgColor:{rgb: aPreencher ? XLS_AMARELO : zebra}},
                  font:{sz:10,color:{rgb:"222222"}}, border:xlsBordas(),
                  alignment:{ horizontal: c===0 ? "left" : (c===1 ? "center" : (c<=3 ? "right" : "left")),
                              vertical:"center", wrapText: c===0 || c===6 } };
                if (c===2) cl.z = "#,##0.0";
                if (c===3) cl.z = "R$ #,##0.00";
              });
            });
            const wb = XLSX.utils.book_new();
            XLSX.utils.book_append_sheet(wb, ws, "Cotação");
            XLSX.writeFile(wb, `Cotacao_${tipoLabel}_${safraLabel}_${safraAtiva}`.replace(/[\/\\]/g,"-")+".xlsx");
          }

          return (
            <div style={{color:"#e8f4fd"}}>
              <div style={{background:"#111d35",borderBottom:"1px solid #1e3a5f",padding:"10px 20px",display:"flex",alignItems:"center",justifyContent:"space-between",flexWrap:"wrap",gap:8}}>
                <div>
                  <div style={{fontSize:10,color:"var(--t-fg-f59e0b, #f59e0b)",letterSpacing:3,textTransform:"uppercase"}}>Admin · Cotação {tipoLabel} · {safraLabel}</div>
                  <div style={{fontSize:15,fontWeight:700,color:"#e8f4fd"}}>Painel de Mérito — {produtos.length} produtos</div>
                </div>
                <div style={{display:"flex",gap:8,alignItems:"center"}}>
                  <SyncBadge/>
                  <button onClick={exportarCotacaoPlanilha} title="Exporta em .xlsx pra enviar pro grupo de compras preencher fora do app" style={{padding:"9px 16px",background:"#1565C0",border:"none",borderRadius:7,color:"#fff",fontSize:12,fontWeight:700,cursor:"pointer"}}>📊 Exportar planilha</button>
                  <button onClick={abrirFecharCotacao} style={{padding:"9px 16px",background:"#2e7d32",border:"none",borderRadius:7,color:"#fff",fontSize:12,fontWeight:700,cursor:"pointer"}}>✅ Fechar Cotação</button>
                  <button onClick={limparCotacao} title="Zera a lista desta cotação (produtos e preços cotados) pra começar uma safra nova. Não mexe na Programação nem em Compras."
                    style={{padding:"9px 16px",background:"none",border:"1px solid #7f1d1d",borderRadius:7,color:"#f87171",fontSize:12,fontWeight:700,cursor:"pointer"}}>🗑 Limpar lista</button>
                  <button onClick={()=>{const fresh=getCotData(cotContext);setCotData(cotContext,{...fresh});}} style={{padding:"9px 16px",background:"#1e3a5f",border:"1px solid #2a5080",borderRadius:7,color:"#7ab8ff",fontSize:12,cursor:"pointer"}}>↻</button>
                  <button onClick={handleCotLogout} style={{padding:"9px 14px",background:"transparent",border:"1px solid #1e3a5f",borderRadius:7,color:"var(--t-fg-5a7a9a, #5a7a9a)",fontSize:11,cursor:"pointer"}}>Sair</button>
                </div>
              </div>

              {paresParecidos.length>0 && (
                <div style={{margin:"14px 20px 0",padding:"12px 16px",background:"#2a1f0d",border:"1px solid #7a5b00",borderRadius:8}}>
                  <div style={{fontSize:12,fontWeight:700,color:"#f5c542",marginBottom:6}}>⚠ Produto com nome parecido nesta lista</div>
                  <div style={{fontSize:11,color:"var(--t-fg-c9a84c, #c9a84c)",marginBottom:8,lineHeight:1.5}}>
                    Pode ser o mesmo produto escrito de dois jeitos — se for, "Juntar" soma a quantidade das duas linhas numa só. Se forem produtos diferentes de verdade, ignore.
                  </div>
                  {paresParecidos.map(([a,b],i)=>(
                    <div key={i} style={{display:"flex",alignItems:"center",justifyContent:"space-between",gap:10,padding:"6px 0",borderTop:i?"1px solid #4a3a12":"none",flexWrap:"wrap"}}>
                      <div style={{fontSize:12,color:"#e8d8a8"}}>
                        <b>{a.nome}</b> ({fmtQtd(a.qtd_total)} {a.unidade}) &nbsp;×&nbsp; <b>{b.nome}</b> ({fmtQtd(b.qtd_total)} {b.unidade})
                      </div>
                      <button onClick={()=>{
                          if (!window.confirm(`Juntar "${a.nome}" e "${b.nome}" numa linha só, somando a quantidade?\n\nIsso só muda a lista de cotação — não mexe na Programação.`)) return;
                          const setter = isAdub ? setAduboProdutos : isSem ? setSementeProdutos : setInsumoProdutos;
                          setter(cotContext, list => juntarProdutosCotacao(list, a.nome, b.nome));
                        }}
                        style={{padding:"5px 12px",background:"#f5c542",border:"none",borderRadius:5,color:"var(--t-fg-2a1f0d, #2a1f0d)",fontSize:11,fontWeight:700,cursor:"pointer",whiteSpace:"nowrap"}}>🔗 Juntar</button>
                    </div>
                  ))}
                </div>
              )}

              {/* Vencimentos de pagamento (labels manuais, cada um pode ser removido se não for usado nesta cotação) */}
              <div style={{padding:"14px 20px 0",display:"flex",gap:10,flexWrap:"wrap",alignItems:"center"}}>
                <span style={{fontSize:10,color:"var(--t-fg-5a7a9a, #5a7a9a)",letterSpacing:1,textTransform:"uppercase"}}>Datas de pagamento:</span>
                {vencsAtivos.map(vk=>(
                  <div key={vk} style={{display:"flex",alignItems:"center",gap:4}}>
                    <input value={vencLabels[vk]} onChange={e=>setVencLabel(cotContext,vk,e.target.value)}
                      style={{padding:"6px 10px",background:"#111d35",border:"1px solid #1e3a5f",borderRadius:6,color:"#e8f4fd",fontSize:12,outline:"none",width:160}}/>
                    {vencsAtivos.length>1 && (
                      <button onClick={()=>setVencAtivo(cotContext,vk,false)} title="Remover esta opção de pagamento desta cotação"
                        style={{background:"none",border:"none",color:"#f87171",cursor:"pointer",fontSize:14}}>✕</button>
                    )}
                  </div>
                ))}
                {vencsAtivos.length<2 && (
                  <button onClick={()=>setVencAtivo(cotContext,["v1","v2"].find(vk=>!vencAtivos[vk]),true)}
                    style={{padding:"6px 12px",background:"none",border:"1px dashed #1e3a5f",color:"#7ab8ff",borderRadius:6,fontSize:11,cursor:"pointer"}}>+ Adicionar pagamento</button>
                )}
              </div>

              {/* Gestão de fornecedores (cadastro rápido, use a aba Fornecedores para telefone/token/WhatsApp) */}
              <div style={{padding:"14px 20px 0",display:"flex",gap:10,flexWrap:"wrap",alignItems:"center"}}>
                <span style={{fontSize:10,color:"var(--t-fg-5a7a9a, #5a7a9a)",letterSpacing:1,textTransform:"uppercase"}}>Fornecedores ({tipoLabel}):</span>
                {fornecedores.map(f=>(
                  <span key={f.nome} style={{display:"flex",alignItems:"center",gap:5,padding:"4px 6px 4px 10px",background:"#111d35",border:"1px solid #1e3a5f",borderRadius:20,color:"#e8f4fd",fontSize:12}}>
                    {f.nome}
                    <button onClick={()=>removeFornecedor(cotContext.tipo,f.nome)} style={{background:"none",border:"none",color:"#f87171",cursor:"pointer",fontSize:12,padding:0}}>✕</button>
                  </span>
                ))}
                <input value={newSemFornecedor} onChange={e=>setNewSemFornecedor(e.target.value)}
                  onKeyDown={e=>{if(e.key==="Enter"){addFornecedor(cotContext.tipo,newSemFornecedor);setNewSemFornecedor("");}}}
                  placeholder="Nome do fornecedor"
                  style={{padding:"6px 10px",background:"#0a1628",border:"1px solid #1e3a5f",borderRadius:6,color:"#e8f4fd",fontSize:12,outline:"none",width:160}}/>
                <button onClick={()=>{addFornecedor(cotContext.tipo,newSemFornecedor);setNewSemFornecedor("");}} style={{padding:"6px 12px",background:"#2e7d32",border:"none",borderRadius:6,color:"#fff",fontSize:12,cursor:"pointer"}}>+ Adicionar</button>
                <span style={{fontSize:10,color:"var(--t-fg-5a7a9a, #5a7a9a)"}}>Para telefone/token/WhatsApp, veja a aba 👥 Fornecedores.</span>
              </div>

              {/* Status */}
              <div style={{padding:"14px 20px 0",display:"grid",gridTemplateColumns:"repeat(auto-fit,minmax(140px,1fr))",gap:8}}>
                {fornecedores.map((f,i)=>{
                  const pr=allPrices[f.nome]||{};const count=Object.values(pr).filter(v=>v&&(v.v1>0||v.v2>0)).length;const done=count>0;
                  return (
                    <div key={f.nome} style={{padding:"10px 13px",background:"#111d35",borderRadius:9,border:`1px solid ${done?FORN_COLORS[i%8]+"88":"#1e3a5f"}`}}>
                      <div style={{fontSize:10,color:done?FORN_COLORS[i%8]:"var(--t-fg-3a5a7a, #3a5a7a)",marginBottom:3}}>{done?"✓":"⏳"}</div>
                      <div style={{fontSize:12,fontWeight:700,color:done?"#e8f4fd":"var(--t-fg-4a6a8a, #4a6a8a)"}}>{f.nome}</div>
                      <div style={{fontSize:10,color:"var(--t-fg-5a7a9a, #5a7a9a)"}}>{count}/{produtos.length}</div>
                    </div>
                  );
                })}
              </div>

              {/* Tabs */}
              <div style={{padding:"14px 20px 0",display:"flex",gap:3,borderBottom:"1px solid #1e3a5f"}}>
                {[["merit","Mérito"],["summary","Resumo"]].map(([t,l])=>(
                  <button key={t} onClick={()=>setAdminTab(t)} style={{padding:"8px 18px",background:adminTab===t?"#1e3a5f":"transparent",border:"none",borderBottom:adminTab===t?"2px solid #4a9eff":"2px solid transparent",color:adminTab===t?"#e8f4fd":"var(--t-fg-5a7a9a, #5a7a9a)",fontSize:12,cursor:"pointer"}}>{l}</button>
                ))}
              </div>

              {adminTab==="merit"&&(
                <div style={{padding:"14px 20px 40px"}}>
                  <div style={{display:"flex",gap:6,flexWrap:"wrap",marginBottom:14}}>
                    {["Todas",...categorias].map(cat=>(
                      <button key={cat} onClick={()=>setFilterCat(cat)} style={{padding:"4px 11px",background:filterCat===cat?"#1565C0":"#111d35",border:`1px solid ${filterCat===cat?"#1565C0":"#1e3a5f"}`,borderRadius:18,color:filterCat===cat?"#fff":"#7a9ab8",fontSize:10,cursor:"pointer"}}>{cat}</button>
                    ))}
                  </div>
                  {categorias.filter(cat=>filterCat==="Todas"||cat===filterCat).map(cat=>{
                    const prods=filtProds.filter(p=>p.categoria===cat);
                    if(!prods.length) return null;
                    const showIA = isIns && CAT_IA.has(cat);
                    return (
                      <div key={cat} style={{marginBottom:24}}>
                        <div style={{fontSize:10,letterSpacing:3,color:"var(--t-fg-f59e0b, #f59e0b)",textTransform:"uppercase",marginBottom:8,paddingBottom:5,borderBottom:"1px solid #f59e0b33"}}>{cat}</div>
                        <div style={{overflowX:"auto"}}>
                          <table style={{width:"100%",borderCollapse:"collapse",fontSize:11}}>
                            <thead>
                              <tr>
                                <th rowSpan={2} style={thS("left","#111d35")}>Produto</th>
                                {showIA && <th rowSpan={2} style={thS("left","#111d35","#5a7a9a")}>I.A.</th>}
                                <th rowSpan={2} style={thS("center","#111d35")}>Unid.</th>
                                <th rowSpan={2} style={thS("right","#111d35")}>Qtd.</th>
                                <th rowSpan={2} style={thS("right","#111d35")}>Ref.</th>
                                {fornecedores.map((f,i)=>(<th key={f.nome} colSpan={vencsAtivos.length} style={thS("center",FORN_COLORS[i%8]+"22",FORN_COLORS[i%8])}>{f.nome.split(" ")[0]}</th>))}
                                <th rowSpan={2} style={thS("center","#0d2a1a","#4ade80")}>✔ Melhor</th>
                                <th rowSpan={2} style={thS("center","#1a0d0d","#f87171")}>Economia</th>
                                {isEditableList && <th rowSpan={2} style={thS("center","#111d35")}></th>}
                              </tr>
                              <tr>
                                {fornecedores.map((f,i)=>vencsAtivos.map(vk=>(
                                  <th key={f.nome+vk} style={{...thS("right",FORN_COLORS[i%8]+"11",FORN_COLORS[i%8]),fontSize:9}}>{vencLabels[vk]}</th>
                                )))}
                              </tr>
                            </thead>
                            <tbody>
                              {prods.map((p,ri)=>{
                                const key=p.nome.toLowerCase();
                                const fornPrecos=fornecedores.flatMap(f=>vencsAtivos.map(vk=>{const entry=(allPrices[f.nome]||{})[key]||{};const v=entry[vk];return v>0?{v:Number(v),nomeComercial:entry.nomeComercial||"",obs:entry.obs||""}:null;}));
                                const validos=fornPrecos.filter(x=>x!==null).map(x=>x.v);
                                const melhor=validos.length>0?Math.min(...validos):null;
                                const economia=melhor!==null?(p.preco_ref-melhor)*p.qtd_total:null;
                                const bg=ri%2===0?"#0d1e36":"#0f2240";
                                return (
                                  <tr key={key}>
                                    <td style={tdS("left",bg)}>
                                      {isEditableList ? <RecEditCell recKey={recKeyPrefix+p.nome} field="nome" value={p.nome} onCommit={v=>updateEditableField(p.nome,"nome",v)}/> : p.nome}
                                    </td>
                                    {showIA && <td style={{...tdS("left",bg,"#5a7a9a"),fontSize:10}}><RecEditCell recKey={recKeyPrefix+p.nome+"|ia"} field="ingrediente_ativo" value={p.ingrediente_ativo} onCommit={v=>updateEditableField(p.nome,"ingrediente_ativo",v)}/></td>}
                                    <td style={tdS("center",bg,"#5a7a9a")}>
                                      {isEditableList ? (
                                        <select value={p.unidade} onChange={e=>updateEditableField(p.nome,"unidade",e.target.value)}
                                          style={{background:"#0d1e36",border:"1px solid #1e3a5f",borderRadius:4,color:"#e8f4fd",fontSize:11,padding:"2px 4px"}}>
                                          {unitOptions.map(u=><option key={u} value={u}>{u}</option>)}
                                        </select>
                                      ) : p.unidade}
                                    </td>
                                    <td style={tdS("right",bg,"#7a9ab8")}>
                                      {isEditableList ? <RecEditCell recKey={recKeyPrefix+p.nome} field="qtd_total" type="number" align="right" value={fmtQtd(p.qtd_total)} onCommit={v=>updateEditableField(p.nome,"qtd_total",v)}/> : fmtQtd(p.qtd_total)}
                                    </td>
                                    <td style={tdS("right",bg,"#4a9eff",true)}>
                                      {isEditableList ? <RecEditCell recKey={recKeyPrefix+p.nome} field="preco_ref" type="number" align="right" value={fmtC(p.preco_ref)} onCommit={v=>updateEditableField(p.nome,"preco_ref",v)}/> : fmtC(p.preco_ref)}
                                    </td>
                                    {fornPrecos.map((fp,fi)=>{const isBest=fp!==null&&fp.v===melhor;
                                      const tip=[fp?.nomeComercial?`Produto: ${fp.nomeComercial}`:null,fp?.obs?`Obs: ${fp.obs}`:null].filter(Boolean).join(" · ")||undefined;
                                      return(
                                      <td key={fi} title={tip} style={{...tdS("right",isBest?"#0d2a1a":bg,isBest?"#4ade80":fp!==null?"#e8f4fd":"#2a3a4a"),fontWeight:isBest?700:400}}>{fp!==null?fmtC(fp.v):"—"}</td>
                                    );})}
                                    <td style={tdS("center","#0d2a1a","#4ade80",true)}>{melhor!==null?fmtC(melhor):"—"}</td>
                                    <td style={{...tdS("right","#1a0d0d"),color:economia>0?"var(--t-fg-4ade80, #4ade80)":economia<0?"#f87171":"var(--t-fg-5a7a9a, #5a7a9a)",fontWeight:700}}>
                                      {economia!==null?(economia>=0?"+":"")+`R$ ${Math.abs(economia).toLocaleString("pt-BR",{minimumFractionDigits:2,maximumFractionDigits:2})}` :"—"}
                                    </td>
                                    {isEditableList && <td style={tdS("center",bg)}><button onClick={()=>deleteEditableRow(p.nome)} style={{background:"none",border:"none",color:"#f87171",cursor:"pointer",fontSize:13}}>✕</button></td>}
                                  </tr>
                                );
                              })}
                            </tbody>
                          </table>
                        </div>
                      </div>
                    );
                  })}
                  {isAdub && (
                    <div style={{padding:"4px 0"}}>
                      {addingAdubo ? (
                        <div style={{display:"flex",gap:6,flexWrap:"wrap",alignItems:"center",background:"#0d1e36",padding:10,borderRadius:6,border:"1px solid #1e3a5f"}}>
                          <input placeholder="Nome do adubo" value={newAdubo.nome} onChange={e=>setNewAdubo(p=>({...p,nome:e.target.value}))}
                            style={{flex:2,minWidth:140,padding:"6px 9px",background:"#0a1628",border:"1px solid #1e3a5f",borderRadius:5,color:"#e8f4fd",fontSize:12,outline:"none"}}/>
                          <select value={newAdubo.unidade} onChange={e=>setNewAdubo(p=>({...p,unidade:e.target.value}))}
                            style={{padding:"6px 9px",background:"#0a1628",border:"1px solid #1e3a5f",borderRadius:5,color:"#e8f4fd",fontSize:12}}>
                            <option value="TN">TN</option>
                            <option value="KG">KG</option>
                          </select>
                          <input placeholder="Qtd. total" type="number" step="any" value={newAdubo.qtd_total} onChange={e=>setNewAdubo(p=>({...p,qtd_total:e.target.value}))}
                            style={{width:110,padding:"6px 9px",background:"#0a1628",border:"1px solid #1e3a5f",borderRadius:5,color:"#e8f4fd",fontSize:12,outline:"none",textAlign:"right"}}/>
                          <input placeholder="Preço ref. (R$)" type="number" step="any" value={newAdubo.preco_ref} onChange={e=>setNewAdubo(p=>({...p,preco_ref:e.target.value}))}
                            style={{width:130,padding:"6px 9px",background:"#0a1628",border:"1px solid #1e3a5f",borderRadius:5,color:"#e8f4fd",fontSize:12,outline:"none",textAlign:"right"}}/>
                          <button onClick={addAduboRow} style={{padding:"7px 14px",background:"#2e7d32",border:"none",borderRadius:5,color:"#fff",fontSize:12,cursor:"pointer"}}>✓ Adicionar</button>
                          <button onClick={()=>setAddingAdubo(false)} style={{padding:"7px 10px",background:"#1e3a5f",border:"none",borderRadius:5,color:"#7a9ab8",fontSize:12,cursor:"pointer"}}>✕</button>
                        </div>
                      ) : (
                        <button onClick={()=>setAddingAdubo(true)} style={{background:"none",border:"1px dashed #1e3a5f",color:"#7ab8ff",borderRadius:6,padding:"6px 14px",fontSize:12,cursor:"pointer"}}>+ Adicionar adubo</button>
                      )}
                    </div>
                  )}
                  {isSem && (
                    <div style={{padding:"4px 0"}}>
                      {addingSemente ? (
                        <div style={{display:"flex",gap:6,flexWrap:"wrap",alignItems:"center",background:"#0d1e36",padding:10,borderRadius:6,border:"1px solid #1e3a5f"}}>
                          <input placeholder="Variedade/híbrido" value={newSemente.nome} onChange={e=>setNewSemente(p=>({...p,nome:e.target.value}))}
                            style={{flex:2,minWidth:140,padding:"6px 9px",background:"#0a1628",border:"1px solid #1e3a5f",borderRadius:5,color:"#e8f4fd",fontSize:12,outline:"none"}}/>
                          <select value={newSemente.unidade} onChange={e=>setNewSemente(p=>({...p,unidade:e.target.value}))}
                            style={{padding:"6px 9px",background:"#0a1628",border:"1px solid #1e3a5f",borderRadius:5,color:"#e8f4fd",fontSize:12}}>
                            <option value="bag">bag</option>
                            <option value="sc">sc</option>
                          </select>
                          <input placeholder="Qtd. total" type="number" step="any" value={newSemente.qtd_total} onChange={e=>setNewSemente(p=>({...p,qtd_total:e.target.value}))}
                            style={{width:110,padding:"6px 9px",background:"#0a1628",border:"1px solid #1e3a5f",borderRadius:5,color:"#e8f4fd",fontSize:12,outline:"none",textAlign:"right"}}/>
                          <input placeholder="Preço ref. (R$)" type="number" step="any" value={newSemente.preco_ref} onChange={e=>setNewSemente(p=>({...p,preco_ref:e.target.value}))}
                            style={{width:130,padding:"6px 9px",background:"#0a1628",border:"1px solid #1e3a5f",borderRadius:5,color:"#e8f4fd",fontSize:12,outline:"none",textAlign:"right"}}/>
                          <button onClick={addSementeRow} style={{padding:"7px 14px",background:"#2e7d32",border:"none",borderRadius:5,color:"#fff",fontSize:12,cursor:"pointer"}}>✓ Adicionar</button>
                          <button onClick={()=>setAddingSemente(false)} style={{padding:"7px 10px",background:"#1e3a5f",border:"none",borderRadius:5,color:"#7a9ab8",fontSize:12,cursor:"pointer"}}>✕</button>
                        </div>
                      ) : (
                        <button onClick={()=>setAddingSemente(true)} style={{background:"none",border:"1px dashed #1e3a5f",color:"#7ab8ff",borderRadius:6,padding:"6px 14px",fontSize:12,cursor:"pointer"}}>+ Adicionar semente</button>
                      )}
                    </div>
                  )}
                  {isIns && (
                    <div style={{padding:"4px 0"}}>
                      {addingInsumo ? (
                        <div style={{display:"flex",gap:6,flexWrap:"wrap",alignItems:"center",background:"#0d1e36",padding:10,borderRadius:6,border:"1px solid #1e3a5f"}}>
                          <input placeholder="Nome do insumo" value={newInsumo.nome} onChange={e=>setNewInsumo(p=>({...p,nome:e.target.value}))}
                            style={{flex:2,minWidth:140,padding:"6px 9px",background:"#0a1628",border:"1px solid #1e3a5f",borderRadius:5,color:"#e8f4fd",fontSize:12,outline:"none"}}/>
                          <select value={newInsumo.categoria} onChange={e=>setNewInsumo(p=>({...p,categoria:e.target.value}))}
                            style={{padding:"6px 9px",background:"#0a1628",border:"1px solid #1e3a5f",borderRadius:5,color:"#e8f4fd",fontSize:12}}>
                            {CATEGORIAS_INSUMOS.map(c=><option key={c} value={c}>{c}</option>)}
                          </select>
                          <select value={newInsumo.unidade} onChange={e=>setNewInsumo(p=>({...p,unidade:e.target.value}))}
                            style={{padding:"6px 9px",background:"#0a1628",border:"1px solid #1e3a5f",borderRadius:5,color:"#e8f4fd",fontSize:12}}>
                            {["L","KG","doses"].map(u=><option key={u} value={u}>{u}</option>)}
                          </select>
                          <input placeholder="Qtd. total" type="number" step="any" value={newInsumo.qtd_total} onChange={e=>setNewInsumo(p=>({...p,qtd_total:e.target.value}))}
                            style={{width:100,padding:"6px 9px",background:"#0a1628",border:"1px solid #1e3a5f",borderRadius:5,color:"#e8f4fd",fontSize:12,outline:"none",textAlign:"right"}}/>
                          <input placeholder="Preço ref. (R$)" type="number" step="any" value={newInsumo.preco_ref} onChange={e=>setNewInsumo(p=>({...p,preco_ref:e.target.value}))}
                            style={{width:120,padding:"6px 9px",background:"#0a1628",border:"1px solid #1e3a5f",borderRadius:5,color:"#e8f4fd",fontSize:12,outline:"none",textAlign:"right"}}/>
                          {CAT_IA.has(newInsumo.categoria) && (<>
                            <input placeholder="Ingrediente ativo" value={newInsumo.ingrediente_ativo} onChange={e=>setNewInsumo(p=>({...p,ingrediente_ativo:e.target.value}))}
                              style={{width:130,padding:"6px 9px",background:"#0a1628",border:"1px solid #1e3a5f",borderRadius:5,color:"#e8f4fd",fontSize:12,outline:"none"}}/>
                            <a href={agrofitSearchUrl(newInsumo.nome)} target="_blank" rel="noopener noreferrer" title="Buscar ingrediente ativo" style={{fontSize:15,textDecoration:"none"}}>🔍</a>
                          </>)}
                          <button onClick={addInsumoRow} style={{padding:"7px 14px",background:"#2e7d32",border:"none",borderRadius:5,color:"#fff",fontSize:12,cursor:"pointer"}}>✓ Adicionar</button>
                          <button onClick={()=>setAddingInsumo(false)} style={{padding:"7px 10px",background:"#1e3a5f",border:"none",borderRadius:5,color:"#7a9ab8",fontSize:12,cursor:"pointer"}}>✕</button>
                        </div>
                      ) : (
                        <button onClick={()=>setAddingInsumo(true)} style={{background:"none",border:"1px dashed #1e3a5f",color:"#7ab8ff",borderRadius:6,padding:"6px 14px",fontSize:12,cursor:"pointer"}}>+ Adicionar insumo</button>
                      )}
                    </div>
                  )}
                </div>
              )}

              {adminTab==="summary"&&(
                <div style={{padding:"16px 20px 40px"}}>
                  <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fit,minmax(260px,1fr))",gap:14}}>
                    {fornecedores.map((f,i)=>{
                      const pr=allPrices[f.nome]||{};const count=Object.values(pr).filter(v=>v&&(v.v1>0||v.v2>0)).length;const total=totalPorForn[i];
                      const bestOf = (prices,key) => { const entry=(prices[key]||{}); const vals=vencsAtivos.map(vk=>entry[vk]).filter(v=>v>0); return vals.length?Math.min(...vals):null; };
                      const wins=produtos.filter(p=>{const v=bestOf(pr,p.nome.toLowerCase());if(!v)return false;const others=fornecedores.filter(x=>x.nome!==f.nome).map(x=>bestOf(allPrices[x.nome]||{},p.nome.toLowerCase())).filter(v2=>v2!==null);return others.every(v2=>v<=v2);}).length;
                      return (
                        <div key={f.nome} style={{background:"#111d35",borderRadius:11,padding:"18px",border:`1px solid ${count>0?FORN_COLORS[i%8]+"66":"#1e3a5f"}`}}>
                          <div style={{display:"flex",justifyContent:"space-between",alignItems:"flex-start",marginBottom:14}}>
                            <div>
                              <div style={{fontSize:16,fontWeight:700,color:count>0?"#e8f4fd":"var(--t-fg-4a6a8a, #4a6a8a)"}}>{f.nome}</div>
                              <div style={{fontSize:10,color:FORN_COLORS[i%8],marginTop:2}}>{count} produtos cotados</div>
                            </div>
                            <div style={{width:36,height:36,borderRadius:"50%",background:FORN_COLORS[i%8]+"33",border:`2px solid ${FORN_COLORS[i%8]}`,display:"flex",alignItems:"center",justifyContent:"center",fontSize:14,fontWeight:800,color:FORN_COLORS[i%8]}}>{i+1}</div>
                          </div>
                          <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:10}}>
                            <StatC label="Total cotado" value={total>0?`R$ ${total.toLocaleString("pt-BR",{minimumFractionDigits:2,maximumFractionDigits:2})}`:"—"} color={FORN_COLORS[i%8]}/>
                            <StatC label="Menores preços" value={wins>0?`${wins} produtos`:"—"} color="#4ade80"/>
                            <StatC label="Ref. total" value={`R$ ${totalRef2.toLocaleString("pt-BR",{minimumFractionDigits:2,maximumFractionDigits:2})}`} color="#5a7a9a"/>
                            <StatC label="Cobertura" value={count>0?`${Math.round(count/produtos.length*100)}%`:"0%"} color="#f59e0b"/>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          );
        }
        return null;
      })()}

      {/* ══════════════════════════════════════════════════════
          COMPRAS
      ══════════════════════════════════════════════════════ */}
      {appView==="compras" && (
        <div style={{padding:"16px"}}>
          <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fit,minmax(180px,1fr))",gap:12,marginBottom:14}}>
            <div style={{background:"var(--t-bg-ffffff, #fff)",borderRadius:10,padding:14,boxShadow:"0 1px 4px rgba(0,0,0,0.08)"}}>
              <div style={{fontSize:11,color:"var(--t-fg-888888, #888)"}}>Total nesta safra ({safraAtiva})</div>
              <div style={{fontSize:18,fontWeight:800,color:"var(--t-fg-00695c, #00695c)"}}>{fmt(comprasTotais.totalSafraAtiva)}</div>
            </div>
          </div>

          {/* Breadcrumb */}
          <div style={{display:"flex",alignItems:"center",gap:6,marginBottom:14,fontSize:13,flexWrap:"wrap"}}>
            <span onClick={()=>{setComprasSafraSel(null);setComprasCatSel(null);setComprasRevendaSel(null);setComprasVencSel(null);setComprasModoNav("categoria");}}
              style={{cursor:"pointer",fontWeight:comprasSafraSel?600:800,color:"var(--t-fg-00695c, #00695c)"}}>🛒 Compras</span>
            {comprasSafraSel && (<>
              <span style={{color:"var(--t-fg-bbbbbb, #bbb)"}}>›</span>
              <span onClick={()=>{setComprasCatSel(null);setComprasRevendaSel(null);setComprasVencSel(null);}} style={{cursor:"pointer",fontWeight:(comprasCatSel||comprasRevendaSel||comprasVencSel)?600:800,color:"var(--t-fg-00695c, #00695c)"}}>📁 Compras</span>
            </>)}
            {comprasCatSel && (<>
              <span style={{color:"var(--t-fg-bbbbbb, #bbb)"}}>›</span>
              <span style={{fontWeight:800,color:"var(--t-fg-00695c, #00695c)"}}>{CATEGORIA_COMPRA_ICONS[comprasCatSel]||"📁"} {comprasCatSel}</span>
            </>)}
            {comprasRevendaSel && (<>
              <span style={{color:"var(--t-fg-bbbbbb, #bbb)"}}>›</span>
              <span style={{fontWeight:800,color:"var(--t-fg-00695c, #00695c)"}}>🏪 {comprasRevendaSel}</span>
            </>)}
            {comprasVencSel && (<>
              <span style={{color:"var(--t-fg-bbbbbb, #bbb)"}}>›</span>
              <span style={{fontWeight:800,color:"var(--t-fg-00695c, #00695c)"}}>📅 {rotuloVencimentoCompra(comprasVencSel)}</span>
            </>)}
          </div>

          {/* NÍVEL 0: pastas de safra */}
          {!comprasSafraSel && (<>
            {comprasComSafraErrada.map(g => (
              <div key={g.rotulo} data-safra-errada="1" style={{background:"var(--t-bg-fff8e1, #fff8e1)",border:"1px solid var(--t-bd-ffcc80, #ffcc80)",borderRadius:10,padding:"12px 14px",marginBottom:12,display:"flex",gap:10,alignItems:"center",flexWrap:"wrap"}}>
                <div style={{flex:1,minWidth:220,fontSize:12,color:"var(--t-fg-6d4c00, #6d4c00)"}}>
                  ⚠ <b>{g.recs.length} compra(s)</b> ({fmt(g.total)}) estão gravadas com a safra <b>"{g.rotulo||"(sem safra)"}"</b> e por isso não aparecem aqui.
                  Se são desta safra, corrija o nome:
                </div>
                <button onClick={()=>corrigirSafraDasCompras(g.rotulo)}
                  style={{padding:"7px 12px",fontSize:12,background:"#ef6c00",color:"#fff",border:"none",borderRadius:6,cursor:"pointer",fontWeight:700}}>
                  Corrigir para {safraAtiva}
                </button>
              </div>
            ))}
            <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fill,minmax(200px,1fr))",gap:12,marginBottom:16}}>
              {comprasSafrasList.map(s=>(
                <div key={s.safra} onClick={()=>setComprasSafraSel(s.safra)}
                  style={{background:"var(--t-bg-ffffff, #fff)",borderRadius:10,padding:"16px",boxShadow:"0 1px 4px rgba(0,0,0,0.08)",cursor:"pointer",border:s.safra===safraAtiva?"2px solid #00695c":"1px solid transparent"}}>
                  <div style={{fontSize:26}}>📁</div>
                  <div style={{fontWeight:700,fontSize:14,marginTop:6,color:"var(--t-fg-1a3a1a, #1a3a1a)"}}>Compras</div>
                  <div data-pasta-safra="1" style={{fontSize:11,fontWeight:600,color:"var(--t-fg-00695c, #00695c)",marginTop:2}}>{s.safra}</div>
                  <div style={{fontSize:11,color:"var(--t-fg-888888, #888)",marginTop:4}}>{s.count} lançamento{s.count===1?"":"s"}</div>
                  <div style={{fontSize:14,fontWeight:800,color:"var(--t-fg-00695c, #00695c)",marginTop:2}}>{fmt(s.total)}</div>
                </div>
              ))}
            </div>
          </>)}

          {/* NÍVEL 1: pastas de categoria (ou de revenda) dentro da safra */}
          {comprasSafraSel && !comprasCatSel && !comprasRevendaSel && !comprasVencSel && (<>
            <div style={{display:"flex",gap:8,marginBottom:14}}>
              <button onClick={()=>setComprasModoNav("categoria")}
                style={{padding:"6px 14px",borderRadius:6,border:"none",cursor:"pointer",fontSize:12,fontWeight:700,
                  background:comprasModoNav==="categoria"?"#00695c":"var(--t-bg-e0f2f1, #e0f2f1)",color:comprasModoNav==="categoria"?"#fff":"var(--t-fg-00695c, #00695c)"}}>📁 Por categoria</button>
              <button onClick={()=>setComprasModoNav("revenda")}
                style={{padding:"6px 14px",borderRadius:6,border:"none",cursor:"pointer",fontSize:12,fontWeight:700,
                  background:comprasModoNav==="revenda"?"#00695c":"var(--t-bg-e0f2f1, #e0f2f1)",color:comprasModoNav==="revenda"?"#fff":"var(--t-fg-00695c, #00695c)"}}>🏪 Por revenda</button>
              <button data-compras-vencimento="1" onClick={()=>setComprasModoNav("vencimento")}
                style={{padding:"6px 14px",borderRadius:6,border:"none",cursor:"pointer",fontSize:12,fontWeight:700,
                  background:comprasModoNav==="vencimento"?"#00695c":"var(--t-bg-e0f2f1, #e0f2f1)",color:comprasModoNav==="vencimento"?"#fff":"var(--t-fg-00695c, #00695c)"}}>📅 Por vencimento</button>
            </div>

            {comprasModoNav==="vencimento" && (()=>{
              const semData = vendasRecords.filter(v => (Number(v.qtd)||parseNumBR(v.qtd)) > 0 && !parseDataFlexivel(v.dataPagamento));
              if (!semData.length) return null;
              return (
                <div data-vendas-sem-data="1" style={{background:"var(--t-bg-fff8e1, #fff8e1)",border:"1px solid var(--t-bd-ffe082, #ffe082)",borderRadius:8,padding:"8px 12px",fontSize:12,color:"var(--t-fg-6d4c41, #6d4c41)",marginBottom:12}}>
                  ⚠ {semData.length} venda(s) sem data de pagamento que dê pra ler — não entram no "a receber" dos meses:{" "}
                  {semData.slice(0,6).map(v=>`${v.cultura||""} ${v.comprador||""} (${(v.dataPagamento||"").trim()||"em branco"})`).join(" · ")}{semData.length>6?" …":""}. Corrija a Dt. Pgto em Vendas (ex.: 30/04/2027).
                </div>
              );
            })()}
            {comprasModoNav==="vencimento" && (()=>{
              const meses = comprasVencimentosList.filter(v => /^\d{4}-\d{2}$/.test(v.chave));
              if (!meses.length) return null;
              let acum = 0;
              return (
                <div data-fluxo-caixa="1" style={{background:"var(--t-bg-ffffff, #fff)",borderRadius:10,marginBottom:14,boxShadow:"0 1px 4px rgba(0,0,0,0.08)",overflow:"hidden"}}>
                  <div style={{padding:"10px 14px",fontSize:13,fontWeight:800,color:"var(--t-fg-1a3a1a, #1a3a1a)",borderBottom:"1px solid var(--t-bd-eeeeee, #eee)"}}>📊 Fluxo de caixa mês a mês <span style={{fontWeight:400,fontSize:11,color:"var(--t-fg-888888, #888)"}}>(compras desta safra × vendas a receber)</span></div>
                  <div style={{overflowX:"auto"}}>
                    <table style={{width:"100%",borderCollapse:"collapse",fontSize:12,fontVariantNumeric:"tabular-nums"}}>
                      <thead><tr style={{background:"var(--t-bg-f5f5f5, #f5f5f5)"}}>
                        {["Mês","A pagar","Já pago","A receber (vendas)","Saldo do mês","Saldo acumulado"].map(h=><th key={h} style={{padding:"6px 10px",textAlign:h==="Mês"?"left":"right",fontSize:10,letterSpacing:1,textTransform:"uppercase",color:"var(--t-fg-555555, #555)",whiteSpace:"nowrap"}}>{h}</th>)}
                      </tr></thead>
                      <tbody>
                        {meses.map((v,i)=>{ const saldo = v.receber - v.total; acum += saldo; return (
                          <tr key={v.chave} onClick={()=>setComprasVencSel(v.chave)} style={{background:i%2?"var(--t-bg-fafafa, #fafafa)":"var(--t-bg-ffffff, #fff)",cursor:"pointer"}}>
                            <td style={{padding:"6px 10px",fontWeight:700,whiteSpace:"nowrap"}}>{rotuloVencimentoCompra(v.chave)}</td>
                            <td style={{padding:"6px 10px",textAlign:"right",color:"var(--t-fg-c62828, #c62828)",fontWeight:v.aPagar?700:400,whiteSpace:"nowrap"}}>{v.aPagar ? fmt(v.aPagar) : ""}</td>
                            <td style={{padding:"6px 10px",textAlign:"right",color:"var(--t-fg-9e9e9e, #9e9e9e)",whiteSpace:"nowrap"}}>{v.pago ? fmt(v.pago) : ""}</td>
                            <td style={{padding:"6px 10px",textAlign:"right",color:"var(--t-fg-2e7d32, #2e7d32)",fontWeight:v.receber?700:400,whiteSpace:"nowrap"}}>{v.receber ? fmt(v.receber) : ""}</td>
                            <td style={{padding:"6px 10px",textAlign:"right",fontWeight:700,color:saldo>=0?"var(--t-fg-2e7d32, #2e7d32)":"var(--t-fg-c62828, #c62828)",whiteSpace:"nowrap"}}>{fmt(saldo)}</td>
                            <td style={{padding:"6px 10px",textAlign:"right",fontWeight:700,color:acum>=0?"var(--t-fg-2e7d32, #2e7d32)":"var(--t-fg-c62828, #c62828)",whiteSpace:"nowrap"}}>{fmt(acum)}</td>
                          </tr>); })}
                      </tbody>
                    </table>
                  </div>
                </div>
              );
            })()}
            {comprasModoNav==="vencimento" && (
              comprasVencimentosList.length===0 ? (
                <div style={{background:"var(--t-bg-ffffff, #fff)",borderRadius:10,padding:"24px",textAlign:"center",color:"var(--t-fg-999999, #999)",fontSize:12,boxShadow:"0 1px 4px rgba(0,0,0,0.08)"}}>Nenhuma compra nesta safra ainda.</div>
              ) : (
                <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fill,minmax(180px,1fr))",gap:12,marginBottom:16}}>
                  {comprasVencimentosList.map(v=>{
                    const saldo = v.receber - v.total;
                    return (
                    <div key={v.chave} data-venc-mes={v.chave} onClick={()=>setComprasVencSel(v.chave)}
                      style={{background:"var(--t-bg-ffffff, #fff)",borderRadius:10,padding:"16px",boxShadow:"0 1px 4px rgba(0,0,0,0.08)",cursor:"pointer"}}>
                      <div style={{fontSize:24}}>📅</div>
                      <div style={{fontWeight:700,fontSize:13,marginTop:6,color:"var(--t-fg-1a3a1a, #1a3a1a)"}}>{rotuloVencimentoCompra(v.chave)}</div>
                      <div style={{fontSize:11,color:"var(--t-fg-888888, #888)",marginTop:4}}>{v.count ? `${v.count} lançamento${v.count===1?"":"s"}` : "Só vendas, sem compra vencendo"}</div>
                      {v.aPagar>0 && <div style={{fontSize:13,fontWeight:800,color:"var(--t-fg-c62828, #c62828)",marginTop:2}}>A pagar: {fmt(v.aPagar)}</div>}
                      {v.pago>0 && <div style={{fontSize:v.aPagar>0?11:13,fontWeight:v.aPagar>0?700:800,color:"var(--t-fg-757575, #757575)",marginTop:2}}>✓ Pago: {fmt(v.pago)}</div>}
                      {v.chave==="sem" && <div style={{fontSize:13,fontWeight:800,color:"var(--t-fg-8d6e63, #8d6e63)",marginTop:2}}>{fmt(v.total)}</div>}
                      {v.receber>0 && (<>
                        <div style={{fontSize:12,fontWeight:700,color:"var(--t-fg-2e7d32, #2e7d32)",marginTop:2}}>A receber (vendas): {fmt(v.receber)}</div>
                        <div style={{fontSize:11,fontWeight:700,color:saldo>=0?"var(--t-fg-2e7d32, #2e7d32)":"var(--t-fg-c62828, #c62828)",marginTop:2}}>Saldo do mês: {fmt(saldo)}</div>
                      </>)}
                    </div>
                  );})}
                </div>
              )
            )}

            {comprasModoNav==="vencimento" ? null : comprasModoNav==="categoria" ? (<>
              <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fill,minmax(180px,1fr))",gap:12,marginBottom:16}}>
                {comprasCategoriasList.map(c=>(
                  <div key={c.categoria} onClick={()=>setComprasCatSel(c.categoria)}
                    style={{background:"var(--t-bg-ffffff, #fff)",borderRadius:10,padding:"16px",boxShadow:"0 1px 4px rgba(0,0,0,0.08)",cursor:"pointer"}}>
                    <div style={{fontSize:24}}>{CATEGORIA_COMPRA_ICONS[c.categoria]||"📁"}</div>
                    <div style={{fontWeight:700,fontSize:13,marginTop:6,color:"var(--t-fg-1a3a1a, #1a3a1a)"}}>{c.categoria}</div>
                    <div style={{fontSize:11,color:"var(--t-fg-888888, #888)",marginTop:4}}>{c.count} lançamento{c.count===1?"":"s"}</div>
                    <div style={{fontSize:13,fontWeight:800,color:"var(--t-fg-00695c, #00695c)",marginTop:2}}>{fmt(c.total)}</div>
                    {c.aPagar>0 && <div style={{fontSize:11,fontWeight:700,color:"var(--t-fg-c62828, #c62828)",marginTop:2}}>A pagar: {fmt(c.aPagar)}</div>}
                  </div>
                ))}
              </div>
              <div style={{background:"var(--t-bg-ffffff, #fff)",borderRadius:10,padding:"14px 18px",display:"flex",gap:8,alignItems:"center",boxShadow:"0 1px 4px rgba(0,0,0,0.08)"}}>
                <input placeholder="Nova categoria (ex: Calcário/Corretivos)" value={novaPastaNome} onChange={e=>setNovaPastaNome(e.target.value)}
                  style={{flex:1,padding:"7px 10px",fontSize:12,border:"1px solid var(--t-bd-cccccc, #ccc)",borderRadius:6}}/>
                <button onClick={()=>{if(novaPastaNome.trim()){setComprasCatSel(novaPastaNome.trim());setNovaPastaNome("");}}}
                  disabled={!novaPastaNome.trim()}
                  style={{padding:"7px 14px",background:"#00695c",color:"#fff",border:"none",borderRadius:6,fontSize:12,cursor:"pointer",opacity:novaPastaNome.trim()?1:0.5}}>+ Nova pasta de categoria</button>
              </div>
            </>) : (
              comprasRevendasList.length===0 ? (
                <div style={{background:"var(--t-bg-ffffff, #fff)",borderRadius:10,padding:"24px",textAlign:"center",color:"var(--t-fg-999999, #999)",fontSize:12,boxShadow:"0 1px 4px rgba(0,0,0,0.08)"}}>
                  Nenhuma compra com revenda/fornecedor preenchido nesta safra ainda.
                </div>
              ) : (
                <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fill,minmax(180px,1fr))",gap:12,marginBottom:16}}>
                  {comprasRevendasList.map(rv=>(
                    <div key={rv.revenda} onClick={()=>setComprasRevendaSel(rv.revenda)}
                      style={{background:"var(--t-bg-ffffff, #fff)",borderRadius:10,padding:"16px",boxShadow:"0 1px 4px rgba(0,0,0,0.08)",cursor:"pointer"}}>
                      <div style={{fontSize:24}}>🏪</div>
                      <div style={{fontWeight:700,fontSize:13,marginTop:6,color:"var(--t-fg-1a3a1a, #1a3a1a)"}}>{rv.revenda}</div>
                      <div style={{fontSize:11,color:"var(--t-fg-888888, #888)",marginTop:4}}>{rv.count} lançamento{rv.count===1?"":"s"}</div>
                      <div style={{fontSize:13,fontWeight:800,color:"var(--t-fg-00695c, #00695c)",marginTop:2}}>{fmt(rv.total)}</div>
                      {rv.aPagar>0 && <div style={{fontSize:11,fontWeight:700,color:"var(--t-fg-c62828, #c62828)",marginTop:2}}>A pagar: {fmt(rv.aPagar)}</div>}
                    </div>
                  ))}
                </div>
              )
            )}
          </>)}

          {/* NÍVEL 2: registros da safra + categoria (ou revenda) selecionadas */}
          {comprasSafraSel && (comprasCatSel || comprasRevendaSel || comprasVencSel) && (<>
            {comprasCatSel ? (
              <div style={{background:"var(--t-bg-ffffff, #fff)",borderRadius:10,padding:"14px 18px",marginBottom:14,boxShadow:"0 1px 4px rgba(0,0,0,0.08)"}}>
                <div style={{display:"flex",gap:8,flexWrap:"wrap"}}>
                  <button onClick={()=>{setNewCompra(p=>({...p,safra:comprasSafraSel,categoria:comprasCatSel}));setAddingCompra(a=>!a);}}
                    style={{padding:"6px 14px",background:"none",border:"1px dashed #00695c",color:"var(--t-fg-00695c, #00695c)",borderRadius:6,fontSize:11,cursor:"pointer"}}>+ Lançamento manual</button>
                  <button onClick={()=>{setShowImportCompra(true);setImportCompraPreview(null);setImportCompraErro("");}}
                    style={{padding:"6px 14px",background:"var(--t-bg-e0f2f1, #e0f2f1)",border:"none",color:"var(--t-fg-00695c, #00695c)",borderRadius:6,fontSize:11,fontWeight:700,cursor:"pointer"}}>📥 Importar planilha</button>
                  <button onClick={exportarComprasPlanilha} disabled={!comprasRecordsFiltrados.length}
                    title="Exporta esta lista em .xlsx — só o que está na tabela, sem os painéis de análise. Pra imprimir e entregar em mãos, por exemplo pra quem confere a entrega das sementes."
                    style={{padding:"6px 14px",background:"var(--t-bg-e0f2f1, #e0f2f1)",border:"none",color:"var(--t-fg-00695c, #00695c)",borderRadius:6,fontSize:11,fontWeight:700,cursor:comprasRecordsFiltrados.length?"pointer":"default",opacity:comprasRecordsFiltrados.length?1:0.5}}>📊 Exportar planilha</button>
                  {comprasSafraSel===safraAtiva && CATEGORIAS_COMPRA_PADRAO.includes(comprasCatSel) && (
                    <button onClick={()=>{
                        const relatorio = atualizarCustoPorCategoria(comprasCatSel, comprasSafraSel);
                        setCustoCompraMsg({categoria:comprasCatSel, relatorio});
                        setTimeout(()=>setCustoCompraMsg(null), 8000);
                      }}
                      style={{padding:"6px 14px",background:"#1565C0",border:"none",borderRadius:6,color:"#fff",fontSize:11,fontWeight:700,cursor:"pointer"}}>💰 Atualizar Custo na Programação</button>
                  )}
                  {comprasSafraSel===safraAtiva && (
                    <button data-apagar-pasta="1" onClick={()=>apagarTodosDaPasta(comprasCatSel)} disabled={!comprasRecordsFiltrados.length}
                      title="Apaga todos os lançamentos desta pasta na safra atual, pra reimportar a planilha limpa. Pede pra digitar APAGAR e guarda um ponto de retorno antes."
                      style={{padding:"6px 14px",background:"var(--t-bg-ffffff, #fff)",border:"1px solid #e57373",borderRadius:6,color:"var(--t-fg-c62828, #c62828)",fontSize:11,fontWeight:700,cursor:comprasRecordsFiltrados.length?"pointer":"default",opacity:comprasRecordsFiltrados.length?1:0.5}}>🗑 Apagar todos desta pasta</button>
                  )}
                  {/* Aparece mesmo sem nenhum lançamento automático na tela: é justamente quando
                      todos foram removidos que o usuário precisa refazer, e esconder o botão aí
                      deixava sem saída — o automático não recria o que já passou por ele uma vez. */}
                  {(comprasCatSel||"").startsWith("Químicos") && (
                    <button onClick={()=>{
                        const auto = comprasRecords.filter(r=>r.origemProg);
                        const msg = auto.length
                          ? `Apagar ${auto.length} lançamento(s) que vieram da Programação e lançar tudo de novo, somado por produto?`
                          : `Lançar de novo, a partir da Programação, as compras de químicos desta safra?\n\nUse isto quando os lançamentos foram removidos e você quer que voltem.`;
                        if (!window.confirm(`${msg}\n\nLançamento digitado à mão ou importado de planilha não é tocado. Fica um ponto de retorno salvo antes.`)) return;
                        salvarSnapshot(`Relançar compras da Programação`, { compras: comprasRecords });
                        liberarApagarCompras();
                        setComprasRecords(rs => rs.filter(r => !r.origemProg));
                        setComprasProgLancadas([]);
                      }}
                      title="Apaga os lançamentos marcados com 🔗 Programação e refaz todos, juntando num só o mesmo produto de várias culturas. Lançamento manual ou importado não é afetado."
                      style={{padding:"6px 14px",background:"var(--t-bg-fff3e0, #fff3e0)",border:"1px solid #ffb74d",borderRadius:6,color:"var(--t-fg-e65100, #e65100)",fontSize:11,fontWeight:700,cursor:"pointer"}}>🔄 Relançar da Programação</button>
                  )}
                  {(comprasCatSel||"").startsWith("Químicos") && (
                    <button onClick={()=>setConferirVolumes(v=>!v)}
                      title="Mostra, produto por produto, de qual cultura saiu cada volume e o que ficou de fora do lançamento — com o motivo."
                      style={{padding:"6px 14px",background:conferirVolumes?"#1565C0":"var(--t-bg-e3f2fd, #e3f2fd)",border:"1px solid var(--t-bd-90caf9, #90caf9)",borderRadius:6,color:conferirVolumes?"#fff":"var(--t-fg-1565c0, #1565C0)",fontSize:11,fontWeight:700,cursor:"pointer"}}>🔎 Conferir volumes</button>
                  )}
                </div>
                {conferirVolumes && (comprasCatSel||"").startsWith("Químicos") && (()=>{
                  const temporada = comprasCatSel.includes("Inverno") ? "Inverno" : "Verão";
                  const todos = conferirVolumesProgramacao(temporada==="Inverno"?dataInverno:dataVerao, temporada);
                  const achados = conferirTodosProdutos ? todos : todos.filter(a=>a.temAlgoAContar);
                  return (
                    <div data-conferencia="1" style={{background:"var(--t-bg-ffffff, #fff)",border:"1px solid var(--t-bd-90caf9, #90caf9)",borderRadius:8,padding:14,marginTop:10}}>
                      <div style={{fontSize:12,fontWeight:700,color:"var(--t-fg-1565c0, #1565C0)",marginBottom:4}}>🔎 Conferência dos volumes — Programação {temporada}</div>
                      <div style={{fontSize:11,color:"var(--t-fg-888888, #888)",marginBottom:8,lineHeight:1.5}}>
                        Produto que entrou em Compras mas deixou alguma cultura de fora, ou que corre risco de virar dois lançamentos.
                        Produto que está somando tudo certo não aparece — marque abaixo pra ver todos.
                      </div>
                      <label style={{display:"flex",alignItems:"center",gap:6,fontSize:11,color:"var(--t-fg-1565c0, #1565C0)",marginBottom:10,cursor:"pointer"}}>
                        <input type="checkbox" checked={conferirTodosProdutos} onChange={e=>setConferirTodosProdutos(e.target.checked)}/>
                        Mostrar todos os produtos ({todos.length}), inclusive os que estão certos
                      </label>
                      {!achados.length && (
                        <div style={{fontSize:12,color:"var(--t-fg-2e7d32, #2e7d32)",fontWeight:600}}>✓ Nenhum problema: todo produto lançado está com o volume completo de todas as culturas.</div>
                      )}
                      {achados.map((a,i)=>(
                        <div key={i} style={{borderTop:i?"1px solid var(--t-bd-f0f0f0, #f0f0f0)":"none",padding:"10px 0"}}>
                          <div style={{fontSize:12,fontWeight:700,color:"var(--t-fg-333333, #333)"}}>{a.produto}</div>
                          <div style={{fontSize:11,color:"var(--t-fg-2e7d32, #2e7d32)",marginTop:3}}>
                            Entrou: {a.dentro.map(d=>`${d.cultura} ${fmtN(d.qtd,2)} ${d.unidade}`).join(" · ")}
                            {/* Só mostra o total quando a unidade é a mesma: somar litro com quilo
                                daria um número que não quer dizer nada. */}
                            {a.totalPorUnidade.length===1 && <> = <b>{fmtN(a.totalPorUnidade[0].qtd,2)} {a.totalPorUnidade[0].unidade}</b></>}
                          </div>
                          {a.faltando.map((f,j)=>(
                            <div key={j} style={{fontSize:11,color:"var(--t-fg-c62828, #c62828)",marginTop:3}}>
                              ⚠ Ficou de fora: <b>{f.cultura}</b> ({f.categoria}) {f.qtd>0?`${fmtN(f.qtd,2)} ${f.unidade} `:""}— {f.motivo}
                            </div>
                          ))}
                          {a.alertas.map((t,j)=>(
                            <div key={j} style={{fontSize:11,color:"var(--t-fg-e65100, #e65100)",marginTop:3}}>⚠ {t}</div>
                          ))}
                          {a.outros.map((o,j)=>(
                            <div key={j} style={{fontSize:11,color:"var(--t-fg-999999, #999)",marginTop:3}}>
                              ○ Fora de propósito: <b>{o.cultura}</b> {o.qtd>0?`${fmtN(o.qtd,2)} ${o.unidade} `:""}— {o.motivo}
                            </div>
                          ))}
                        </div>
                      ))}
                      <div style={{fontSize:11,color:"var(--t-fg-888888, #888)",marginTop:8,lineHeight:1.5}}>
                        Depois de completar o que faltou na Programação, volte aqui e use <b>🔄 Relançar da Programação</b> pra refazer os lançamentos com o volume certo.
                      </div>
                    </div>
                  );
                })()}
                <div style={{fontSize:11,color:"var(--t-fg-999999, #999)",marginTop:8}}>Fechar uma cotação de adubação lança automaticamente aqui. Use o lançamento manual para registrar compras feitas fora da cotação (ex: calcário, gesso, semente de planta de cobertura).</div>
                {custoCompraMsg && custoCompraMsg.categoria===comprasCatSel && (
                  <div style={{padding:"8px 14px",background:"var(--t-bg-e3f2fd, #e3f2fd)",color:"var(--t-fg-1565c0, #1565C0)",borderRadius:6,fontSize:12,marginTop:8}}>
                    {custoCompraMsg.importadas != null
                      ? `✓ ${custoCompraMsg.importadas} compra(s) lançadas. ${custoCompraMsg.vinculadas} vinculada(s) à Programação, atualizando o preço de compra de ${custoCompraMsg.tocados} produto(s).`
                      : custoCompraMsg.relatorio.length===0
                      ? "Nenhum produto com compras suficientes nesta categoria pra calcular o custo médio."
                      : custoCompraMsg.relatorio.map((r,i)=>`✓ ${r.produto||r.cultura}: ${fmt(r.precoMedio)}${r.produto?"/unid.":"/ha"}`).join("  •  ")}
                  </div>
                )}
              </div>
            ) : (
              comprasVencSel ? (()=>{
                const g = comprasVencimentosList.find(v=>v.chave===comprasVencSel) || { total:0, receber:0 };
                return (
                  <div style={{fontSize:12,color:"var(--t-fg-555555, #555)",marginBottom:14,lineHeight:1.6}}>
                    Compras desta safra com vencimento em <b>{rotuloVencimentoCompra(comprasVencSel)}</b>, de qualquer categoria, por data de vencimento.<br/>
                    {g.aPagar>0 && <b style={{color:"var(--t-fg-c62828, #c62828)",marginRight:8}}>A pagar: {fmt(g.aPagar)}</b>}
                    {g.pago>0 && <b style={{color:"var(--t-fg-757575, #757575)",marginRight:8}}>✓ Pago: {fmt(g.pago)}</b>}
                    {comprasVencSel==="sem" && <b style={{color:"var(--t-fg-8d6e63, #8d6e63)"}}>Total: {fmt(g.total)}</b>}
                    {g.receber>0 && <> · <b style={{color:"var(--t-fg-2e7d32, #2e7d32)"}}>A receber de vendas no mês: {fmt(g.receber)}</b> · <b style={{color:g.receber-g.total>=0?"var(--t-fg-2e7d32, #2e7d32)":"var(--t-fg-c62828, #c62828)"}}>Saldo: {fmt(g.receber-g.total)}</b></>}
                    {(g.vendas||[]).length>0 && (
                      <div data-vendas-do-mes="1" style={{marginTop:8,background:"var(--t-bg-f1f8e9, #f1f8e9)",borderRadius:8,padding:"8px 12px",overflowX:"auto"}}>
                        <div style={{fontSize:11,fontWeight:700,color:"var(--t-fg-2e7d32, #2e7d32)",marginBottom:4}}>Vendas que entram no mês ({g.vendas.length})</div>
                        <table style={{borderCollapse:"collapse",fontSize:11,width:"100%"}}><tbody>
                          {[...g.vendas].sort((a,b)=>{ const pa=parseDataFlexivel(a.dataPagamento), pb=parseDataFlexivel(b.dataPagamento); return (pa?pa.d:0)-(pb?pb.d:0); }).map(v=>{
                            const nv = x => typeof x === "number" ? x : parseNumBR(x);
                            return (
                            <tr key={v.id}>
                              <td style={{padding:"2px 8px 2px 0",whiteSpace:"nowrap"}}>{v.dataPagamento}</td>
                              <td style={{padding:"2px 8px",fontWeight:600}}>{v.cultura}</td>
                              <td style={{padding:"2px 8px"}}>{v.comprador}</td>
                              <td style={{padding:"2px 8px",textAlign:"right",whiteSpace:"nowrap"}}>{fmtN(nv(v.qtd),0)} {v.unidade||""} × {fmt(nv(v.preco))}</td>
                              <td style={{padding:"2px 0 2px 8px",textAlign:"right",fontWeight:700,whiteSpace:"nowrap"}}>{fmt(nv(v.qtd)*nv(v.preco))}</td>
                            </tr>);
                          })}
                        </tbody></table>
                      </div>
                    )}
                  </div>
                );
              })() :
              <div style={{fontSize:11,color:"var(--t-fg-999999, #999)",marginBottom:14}}>Todas as compras dessa revenda nesta safra, de qualquer categoria — útil pra montar o próximo pedido.</div>
            )}

            {showImportCompra && (
              <div style={{position:"fixed",inset:0,background:"rgba(0,0,0,0.4)",display:"flex",alignItems:"center",justifyContent:"center",zIndex:1000,padding:16}}>
                {/* Com a prévia aberta a janela ocupa quase a tela toda: são 9 colunas e o menu de
                    vínculo com a Programação, e numa janela estreita era preciso rolar de lado
                    pra comparar o produto da planilha com o da Programação. */}
                <div data-import-compra="1" style={{background:"var(--t-bg-ffffff, #fff)",borderRadius:10,padding:20,maxWidth:importCompraPreview?1500:680,width:"100%",maxHeight:"92vh",overflowY:"auto"}}>
                  <div style={{fontWeight:700,fontSize:14,color:"var(--t-fg-00695c, #00695c)",marginBottom:10}}>📥 Importar compras (planilha)</div>
                  <div style={{fontSize:12,color:"var(--t-fg-666666, #666)",marginBottom:12}}>
                    Arquivo .xlsx, .xls ou .csv com colunas: <b>Produto</b>, <b>Unidade</b>, <b>Quantidade</b>, <b>Preço Fechado</b> (ou Valor Total), <b>Fornecedor</b>, <b>Vencimento</b>/<b>Obs</b> (opcional). Todas as linhas entram na safra <b>{comprasSafraSel}</b>, categoria <b>{comprasCatSel}</b> — a mesma pasta onde você está agora.
                  </div>
                  {!importCompraPreview ? (
                    <input type="file" accept=".xlsx,.xls,.csv" onChange={async e=>{
                      const file = e.target.files[0]; if (!file) return;
                      try {
                        const rows = await readSpreadsheetRows(file);
                        const mapeadas = rows.map(row => mapRowByAliases(row, ALIASES_COMPRAS));
                        const registros = mapeadas.map(m => buildCompraRecord(m, comprasCatSel, comprasSafraSel))
                          .map((r, i) => {
                            if (!r) return null;
                            // Casa com a Programação já na leitura, pra prévia mostrar o que casou
                            // sozinho e o que precisa de confirmação antes de aplicar qualquer coisa.
                            const achado = casarCompraNaProgramacao(r.produto, mapeadas[i].ingredienteAtivo||"", candidatosImportCompra);
                            // Unidade: o que a planilha declarou manda, porque descreve a compra
                            // que realmente aconteceu. Vindo em branco — o normal nas planilhas do
                            // grupo de compras — puxa da Programação em vez de cair no padrão
                            // "TN" e deixar defensivo líquido lançado como tonelada.
                            const unidadePlanilha = String(mapeadas[i].unidade||"").trim();
                            const cand = achado && candidatosImportCompra.find(c=>c.chave===achado.chave);
                            const daProgramacao = cand && cand.unidade;
                            // Produto planejado só pelo ingrediente ativo ganha agora o nome
                            // comercial que foi realmente comprado — é a única renomeação que a
                            // importação faz, e só porque ali o nome era um lugar guardado.
                            const guardado = cand && (cand.placeholderIA || achado.porIA);
                            // Sugestão (amarela) também troca o nome se você deixar o vínculo: a
                            // Programação passa a mostrar o produto que veio ("Flex" → "Fomesafen").
                            const renomearPara = guardado || (cand && achado.nivel === "sugestao")
                              ? nomeComercialDaCompra(r.produto, mapeadas[i].ingredienteAtivo || cand.iaBruto || cand.nome)
                              : "";
                            // Concentração diferente da planejada ("Lufenuron 100" x "lufenuron 50"):
                            // a dose da Programação muda na mesma proporção (aqui, dobra).
                            const conc = guardado && achado.iaTexto
                              ? (fatorDoseConcentracao(cand.nome, achado.iaTexto) || fatorDoseConcentracao(cand.iaBruto, achado.iaTexto)) : null;
                            // Inoculante comprado em doses → litros (tamanho da dose no Obs da Programação).
                            const bruto = { quantidade: r.quantidade, precoUnitario: r.precoUnitario, valorTotal: r.valorTotal, unidadePlanilha };
                            const conv = converterCompraEmDoses(bruto, cand);
                            // Mesma compra já lançada (planilha puxada de novo): não entra outra vez —
                            // só atualiza o vínculo (e a conversão de doses, se for o caso).
                            const mesmaLinha = (x, q, pr) => Math.abs((x.quantidade||0)-q) < 0.001 && Math.abs((x.precoUnitario||0)-pr) < 0.005;
                            const ja = comprasRecords.find(x => x.safra===comprasSafraSel && x.categoria===comprasCatSel
                              && chaveProduto(x.produto)===chaveProduto(r.produto) && normalizarNome(x.fornecedor)===normalizarNome(r.fornecedor)
                              && (mesmaLinha(x, r.quantidade, r.precoUnitario) || (conv && mesmaLinha(x, conv.quantidade, conv.precoUnitario))));
                            return { ...r, ...(ja ? { jaImportadaId: ja.id } : {}),
                              unidade: unidadePlanilha || daProgramacao || r.unidade,
                              bruto, ...(conv || {}),
                              unidadePlanilha,
                              renomearPara: renomearPara && chaveProduto(renomearPara) !== achado.chave ? renomearPara : "",
                              doseFator: conc ? { ...conc, ia: achado.iaTexto } : null,
                              // Só o "igual" já entra vinculado. "sugestao" fica escolhido também,
                              // mas a linha aparece destacada pra ser conferida — nada é aplicado
                              // sem passar pelos olhos.
                              vinculoChave: achado ? achado.chave : "",
                              vinculoNivel: achado ? achado.nivel : null,
                              vinculoMotivo: achado ? achado.motivo : "",
                            };
                          }).filter(Boolean);
                        if (!registros.length) { setImportCompraErro("⚠ Nenhuma linha reconhecida. Confira os nomes das colunas."); return; }
                        setImportCompraPreview(registros);
                        setImportCompraErro("");
                      } catch (err) { setImportCompraErro("❌ Erro ao ler o arquivo: "+err.message); }
                      e.target.value = "";
                    }} style={{marginBottom:10}}/>
                  ) : (
                    <div style={{overflowX:"auto",marginBottom:14}}>
                      <div style={{fontSize:12,color:"var(--t-fg-00695c, #00695c)",marginBottom:8}}>{importCompraPreview.length} compra(s) prontas pra importar:</div>
                      <table style={{width:"100%",borderCollapse:"collapse",fontSize:11}}>
                        <thead><tr style={{background:"var(--t-bg-e0f2f1, #e0f2f1)"}}>
                          {["Produto","Unidade","Quantidade","Preço Unit.","Total","Fornecedor","Data","Obs","Na Programação"].map(h=>(
                            <th key={h} style={{padding:"5px 7px",textAlign:"left",color:"var(--t-fg-00695c, #00695c)",textTransform:"uppercase",fontSize:9,whiteSpace:"nowrap"}}>{h}</th>
                          ))}
                        </tr></thead>
                        <tbody>
                          {importCompraPreview.map((r,i)=>{
                            const confirmar = r.vinculoNivel === "sugestao";
                            return (
                            <tr key={r.id} style={{background:confirmar?"var(--t-bg-fffde7, #fffde7)":(i%2===0?"var(--t-bg-ffffff, #fff)":"var(--t-bg-fafafa, #fafafa)")}}>
                              <td style={{padding:"5px 7px",fontWeight:600}}>{r.produto}
                                {r.jaImportadaId && <div style={{fontSize:9,color:"var(--t-fg-1565c0, #1565C0)",fontWeight:600}}>já está em Compras — não duplica, só atualiza o vínculo</div>}
                                {r.conversaoDose && <div style={{fontSize:9,color:"var(--t-fg-6a1b9a, #6a1b9a)",fontWeight:600}}>🧪 {fmtQtd(r.conversaoDose.doses)} doses × {r.conversaoDose.tamanho} → {fmt(r.conversaoDose.precoDose)}/dose = {fmt(r.precoUnitario)}/{r.unidade}</div>}
                                {(()=>{ const c = r.vinculoChave && candidatosImportCompra.find(x=>x.chave===r.vinculoChave);
                                  return c && c.doseConflito ? <div style={{fontSize:9,color:"var(--t-fg-c62828, #c62828)",fontWeight:600}}>⚠ tamanho da dose diferente no Obs da Programação ({c.doseConflito}) — não converti pra litros; acerte o Obs e importe de novo</div> : null; })()}</td>
                              <td style={{padding:"5px 7px"}}>{r.unidade}</td>
                              <td style={{padding:"5px 7px",textAlign:"right"}}>{fmtQtd(r.quantidade)}</td>
                              <td style={{padding:"5px 7px",textAlign:"right"}}>{fmt(r.precoUnitario)}</td>
                              <td style={{padding:"5px 7px",textAlign:"right",fontWeight:600}}>{fmt(r.valorTotal)}</td>
                              <td style={{padding:"5px 7px"}}>{r.fornecedor||"—"}</td>
                              <td style={{padding:"5px 7px"}}>{r.data||"—"}</td>
                              <td style={{padding:"5px 7px",color:"var(--t-fg-888888, #888)"}}>{r.obs||"—"}</td>
                              <td style={{padding:"5px 7px",whiteSpace:"nowrap"}}>
                                <select value={r.vinculoChave||""}
                                  onChange={e=>setImportCompraPreview(ls => ls.map(x => {
                                    if (x.id !== r.id) return x;
                                    // Trocar o vínculo à mão traz a unidade do produto escolhido —
                                    // menos quando a própria planilha declarou uma, que continua
                                    // valendo por descrever a compra como ela foi.
                                    const alvo = candidatosImportCompra.find(c=>c.chave===e.target.value);
                                    // Escolhido à mão: a Programação passa a ter o nome comprado
                                    // ("Flex" → "Fomesafen"), a menos que marque "manter".
                                    const novoNome = alvo ? nomeComercialDaCompra(x.produto, alvo.iaBruto || alvo.nome) : "";
                                    const b = x.bruto || { quantidade:x.quantidade, precoUnitario:x.precoUnitario, valorTotal:x.valorTotal, unidadePlanilha:x.unidadePlanilha };
                                    const conv = converterCompraEmDoses(b, alvo);
                                    const { conversaoDose, ...semConv } = x;
                                    return {...semConv, vinculoChave:e.target.value,
                                      quantidade:b.quantidade, precoUnitario:b.precoUnitario, valorTotal:b.valorTotal,
                                      unidade: x.unidadePlanilha || (alvo && alvo.unidade) || x.unidade,
                                      ...(conv || {}),
                                      renomearPara: novoNome && chaveProduto(novoNome) !== e.target.value ? novoNome : "",
                                      doseFator: null, manterNome: false,
                                      vinculoNivel:e.target.value?"confirmado":null, vinculoMotivo:"escolhido à mão"};
                                  }))}
                                  style={{maxWidth:340,padding:"3px 5px",fontSize:11,borderRadius:4,
                                    border:"1px solid "+(confirmar?"#ffb74d":"var(--t-bd-cccccc, #ccc)")}}>
                                  <option value="">— não vincular (só compra) —</option>
                                  {candidatosImportCompra.map(c=>(
                                    <option key={c.chave} value={c.chave}>{c.nome}{c.culturas.length>1?` (${c.culturas.length} culturas)`:""}</option>
                                  ))}
                                </select>
                                <div style={{fontSize:9,marginTop:2,color:confirmar?"var(--t-fg-e65100, #e65100)":r.vinculoChave?"var(--t-fg-2e7d32, #2e7d32)":"var(--t-fg-999999, #999)"}}>
                                  {confirmar ? "❓ confira: "+r.vinculoMotivo
                                    : r.vinculoChave ? "✓ "+(r.vinculoMotivo||"vinculado")
                                    : "não achei na Programação"}
                                </div>
                                {r.renomearPara && !r.manterNome && (
                                  <div title="A Programação passa a mostrar o nome do produto que foi comprado, em todas as culturas. O ingrediente ativo fica guardado."
                                    style={{fontSize:9,marginTop:2,color:"var(--t-fg-1565c0, #1565C0)",fontWeight:700}}>
                                    ✎ renomeia na Programação para “{r.renomearPara}”
                                    <label style={{marginLeft:6,fontWeight:400,color:"var(--t-fg-555555, #555)",cursor:"pointer"}}>
                                      <input type="checkbox" checked={false} onChange={()=>setImportCompraPreview(ls=>ls.map(x=>x.id===r.id?{...x,manterNome:true}:x))} style={{verticalAlign:"middle",margin:"0 2px"}}/>manter o nome atual
                                    </label>
                                  </div>
                                )}
                                {r.renomearPara && r.manterNome && (
                                  <div style={{fontSize:9,marginTop:2,color:"var(--t-fg-555555, #555)"}}>mantém o nome da Programação · <span onClick={()=>setImportCompraPreview(ls=>ls.map(x=>x.id===r.id?{...x,manterNome:false}:x))} style={{color:"var(--t-fg-1565c0, #1565C0)",cursor:"pointer",textDecoration:"underline"}}>usar “{r.renomearPara}”</span></div>
                                )}
                                {r.doseFator && (
                                  <div style={{fontSize:9,marginTop:2,color:"var(--t-fg-c62828, #c62828)",fontWeight:700}}>
                                    ⚖ concentração {r.doseFator.de} → {r.doseFator.para}: dose na Programação ×{String(Math.round(r.doseFator.fator*100)/100).replace(".", ",")}
                                  </div>
                                )}
                              </td>
                            </tr>
                          );})}
                        </tbody>
                      </table>
                    </div>
                  )}
                  {importCompraErro && <div style={{fontSize:12,color:"var(--t-fg-c62828, #c62828)",marginBottom:10}}>{importCompraErro}</div>}
                  <div style={{display:"flex",justifyContent:"flex-end",gap:8}}>
                    <button onClick={()=>{setShowImportCompra(false);setImportCompraPreview(null);setImportCompraErro("");}}
                      style={{padding:"7px 14px",background:"var(--t-bg-eeeeee, #eee)",border:"none",borderRadius:6,fontSize:12,cursor:"pointer"}}>Cancelar</button>
                    {importCompraPreview && (
                      <button onClick={()=>{
                        // vinculoNivel/vinculoMotivo são só da prévia e não ficam guardados, mas
                        // vinculoChave sim: é ele que diz que esta compra JÁ corresponde a um
                        // produto da Programação, mesmo tendo sido comprada com outro nome. Sem
                        // isso, a marca de "não está na Programação" acusaria errado justamente
                        // os casos de nome diferente que você acabou de confirmar.
                        const limpos = importCompraPreview.map(({vinculoNivel, vinculoMotivo, unidadePlanilha, renomearPara, doseFator, bruto, conversaoDose, manterNome, ...r}) => r);
                        const repetidas = new Map(limpos.filter(r => r.jaImportadaId).map(r => [r.jaImportadaId, r]));
                        setComprasRecords(rs => [
                          ...rs.map(x => { const n = repetidas.get(x.id); return n ? { ...x, vinculoChave: n.vinculoChave, quantidade: n.quantidade, precoUnitario: n.precoUnitario, unidade: n.unidade } : x; }),
                          ...limpos.filter(r => !r.jaImportadaId).map(({jaImportadaId, ...r}) => r),
                        ]);
                        const tocados = levarComprasImportadasPraProgramacao(importCompraPreview, comprasCatSel);
                        const vinculadas = importCompraPreview.filter(r=>r.vinculoChave).length;
                        setShowImportCompra(false); setImportCompraPreview(null); setImportCompraErro("");
                        if (tocados) setCustoCompraMsg({ categoria: comprasCatSel, relatorio: [],
                          importadas: importCompraPreview.length, vinculadas, tocados });
                      }} style={{padding:"7px 14px",background:"#00695c",border:"none",borderRadius:6,color:"#fff",fontSize:12,fontWeight:700,cursor:"pointer"}}>✓ Importar {importCompraPreview.length} compra(s)</button>
                    )}
                  </div>
                </div>
              </div>
            )}

            {comprasForaDaProgramacao.size > 0 && (()=>{
              const nomes = [...new Set(comprasRecordsFiltrados.filter(r=>comprasForaDaProgramacao.has(r.id)).map(r=>r.produto.trim()))];
              return (
                <div style={{background:"var(--t-bg-fff3e0, #fff3e0)",border:"1px solid #ffb74d",borderRadius:8,padding:"10px 14px",marginBottom:10}}>
                  <div style={{fontSize:12,fontWeight:700,color:"var(--t-fg-e65100, #e65100)",marginBottom:4}}>
                    ⚠ {nomes.length} produto(s) comprados que não estão na Programação {(comprasCatSel||"").includes("Inverno")?"Inverno":"Verão"}
                  </div>
                  <div style={{fontSize:12,color:"var(--t-fg-8a4b00, #8a4b00)",lineHeight:1.6}}>{nomes.join(" · ")}</div>
                  <div style={{fontSize:10,color:"var(--t-fg-a06a30, #a06a30)",marginTop:5}}>
                    Enquanto não estiverem cadastrados lá, essas compras não entram no custo da lavoura. Cadastre na Programação e esta marca some sozinha.
                  </div>
                </div>
              );
            })()}

            <div style={{background:"var(--t-bg-ffffff, #fff)",borderRadius:10,overflow:"hidden",boxShadow:"0 1px 4px rgba(0,0,0,0.07)"}}>
              <div style={{overflowX:"auto"}}>
              <table style={{width:"100%",borderCollapse:"collapse",fontSize:12}}>
                <thead>
                  <tr style={{background:"var(--t-bg-e0f2f1, #e0f2f1)"}}>
                    {((comprasCatSel||"").startsWith("Sementes")
                      ? ["Data Compra","Produto","Tratamento de Sementes","Unid.","Qtd.","Preço Unit.","Total","Fornecedor","Vencimento",""]
                      : (comprasRevendaSel || comprasVencSel)
                      ? ["Data Compra","Produto","Categoria","Unid.","Qtd.","Preço Unit.","Total","Fornecedor","Vencimento",""]
                      : ["Data Compra","Produto","Unid.","Qtd.","Preço Unit.","Total","Fornecedor","Vencimento",""]).map(h=>(
                      <th key={h} style={{padding:"7px 9px",textAlign:["Data Compra","Produto","Tratamento de Sementes","Categoria","Fornecedor","Vencimento"].includes(h)?"left":"right",color:"var(--t-fg-00695c, #00695c)",fontSize:10,letterSpacing:1,textTransform:"uppercase",borderBottom:"1px solid #80cbc4",whiteSpace:"nowrap"}}>{h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {comprasRecordsFiltrados.map((r,i)=>(
                    <tr key={r.id} style={{background:i%2===0?"var(--t-bg-ffffff, #fff)":"var(--t-bg-fafafa, #fafafa)"}}>
                      <td style={{padding:"6px 9px"}}><RecEditCell recKey={"compra|"+r.id} field="data" value={r.data} onCommit={v=>updateRecordField(setComprasRecords,r.id,"data",v)}/></td>
                      <td style={{padding:"6px 9px",fontWeight:600}}>
                        <RecEditCell recKey={"compra|"+r.id} field="produto" value={r.produto} onCommit={v=>updateRecordField(setComprasRecords,r.id,"produto",v)}/>
                        {r.origemProg && <span title="Veio automático da Programação (produto com preço, revenda e vencimento preenchidos). Editar aqui é temporário: muda na Programação que atualiza aqui." style={{background:"var(--t-bg-e8f5e9, #e8f5e9)",color:"var(--t-fg-2e7d32, #2e7d32)",borderRadius:8,padding:"1px 6px",fontSize:9,fontWeight:700,whiteSpace:"nowrap"}}>🔗 Programação</span>}
                        {comprasForaDaProgramacao.has(r.id) && <span title="Comprado, mas não existe na Programação desta safra. Cadastre lá pra esta compra entrar no custo da lavoura — a marca some sozinha quando o produto aparecer." style={{background:"var(--t-bg-fff3e0, #fff3e0)",color:"var(--t-fg-e65100, #e65100)",borderRadius:8,padding:"1px 6px",fontSize:9,fontWeight:700,whiteSpace:"nowrap",marginLeft:4}}>⚠ fora da Programação</span>}
                      </td>
                      {(comprasCatSel||"").startsWith("Sementes") && (
                        <td style={{padding:"6px 9px"}}><RecEditCell recKey={"compra|"+r.id} field="tratamento" value={r.tratamento} onCommit={v=>updateRecordField(setComprasRecords,r.id,"tratamento",v)}/></td>
                      )}
                      {(comprasRevendaSel || comprasVencSel) && (
                        <td style={{padding:"6px 9px",color:"var(--t-fg-666666, #666)"}}><RecEditCell recKey={"compra|"+r.id} field="categoria" value={r.categoria} onCommit={v=>updateRecordField(setComprasRecords,r.id,"categoria",v)}/></td>
                      )}
                      <td style={{padding:"6px 9px",textAlign:"right"}}>
                        <select value={r.unidade} onChange={e=>updateRecordField(setComprasRecords,r.id,"unidade",e.target.value)} style={{padding:"3px 5px",fontSize:11,border:"1px solid var(--t-bd-cccccc, #ccc)",borderRadius:3}}>
                          <option value="TN">TN</option>
                          <option value="KG">KG</option>
                          <option value="kg">kg</option>
                          <option value="L">L</option>
                          <option value="doses">doses</option>
                          <option value="bag">bag</option>
                          <option value="sc">sc</option>
                        </select>
                      </td>
                      <td style={{padding:"6px 9px",textAlign:"right"}}><RecEditCell recKey={"compra|"+r.id} field="quantidade" type="number" align="right" value={fmtQtd(r.quantidade)} onCommit={v=>updateCompraQtdPreco(r.id,"quantidade",v)}/></td>
                      <td style={{padding:"6px 9px",textAlign:"right"}}><RecEditCell recKey={"compra|"+r.id} field="precoUnitario" type="number" align="right" value={fmt(r.precoUnitario)} onCommit={v=>updateCompraQtdPreco(r.id,"precoUnitario",v)}/></td>
                      <td style={{padding:"6px 9px",textAlign:"right",fontWeight:700,color:"var(--t-fg-00695c, #00695c)"}}>{fmt(r.valorTotal)}</td>
                      <td style={{padding:"6px 9px"}}><RecEditCell recKey={"compra|"+r.id} field="fornecedor" value={r.fornecedor} onCommit={v=>updateRecordField(setComprasRecords,r.id,"fornecedor",v)}/></td>
                      <td style={{padding:"6px 9px",color:"var(--t-fg-888888, #888)"}}><div style={{display:"flex",alignItems:"center",gap:6}}><RecEditCell recKey={"compra|"+r.id} field="obs" value={r.obs} onCommit={v=>updateRecordField(setComprasRecords,r.id,"obs",v)}/>{parseDataBR(r.obs) && (situacaoPagamentoCompra(r)==="pago"
                         ? <span data-situacao-pag="pago" title="Vencimento já passou: conta considerada paga" style={{fontSize:10,fontWeight:700,color:"var(--t-fg-757575, #757575)",background:"var(--t-bg-eeeeee, #eeeeee)",borderRadius:4,padding:"1px 5px",whiteSpace:"nowrap"}}>✓ pago</span>
                         : <span data-situacao-pag="apagar" style={{fontSize:10,fontWeight:700,color:"var(--t-fg-c62828, #c62828)",background:"var(--t-bg-ffebee, #ffebee)",borderRadius:4,padding:"1px 5px",whiteSpace:"nowrap"}}>a pagar</span>)}</div></td>
                      <td style={{padding:"6px 4px",textAlign:"center"}}>
                        <button onClick={()=>{if(window.confirm("Remover compra?"))deleteRecord(setComprasRecords,r.id);}} style={{background:"none",border:"none",cursor:"pointer",color:"#e57373",fontSize:14}}>✕</button>
                      </td>
                    </tr>
                  ))}
                  {addingCompra && (
                    <tr style={{background:"var(--t-bg-fffde7, #fffde7)"}}>
                      <td style={{padding:"5px 6px"}}><input placeholder="Data Compra" value={newCompra.data} onChange={e=>setNewCompra(p=>({...p,data:e.target.value}))} style={{width:"100%",padding:"3px 5px",fontSize:11,border:"1px solid var(--t-bd-cccccc, #ccc)",borderRadius:3}}/></td>
                      <td style={{padding:"5px 6px"}}><input placeholder="Produto" value={newCompra.produto} onChange={e=>setNewCompra(p=>({...p,produto:e.target.value}))} style={{width:"100%",padding:"3px 5px",fontSize:11,border:"1px solid var(--t-bd-cccccc, #ccc)",borderRadius:3}}/></td>
                      {(comprasCatSel||"").startsWith("Sementes") && (
                        <td style={{padding:"5px 6px"}}><input placeholder="Tratamento de Sementes" value={newCompra.tratamento} onChange={e=>setNewCompra(p=>({...p,tratamento:e.target.value}))} style={{width:"100%",padding:"3px 5px",fontSize:11,border:"1px solid var(--t-bd-cccccc, #ccc)",borderRadius:3}}/></td>
                      )}
                      <td style={{padding:"5px 6px"}}>
                        <select value={newCompra.unidade} onChange={e=>setNewCompra(p=>({...p,unidade:e.target.value}))} style={{width:"100%",padding:"3px 5px",fontSize:11,border:"1px solid var(--t-bd-cccccc, #ccc)",borderRadius:3}}>
                          <option value="TN">TN</option>
                          <option value="KG">KG</option>
                          <option value="kg">kg</option>
                          <option value="L">L</option>
                          <option value="doses">doses</option>
                          <option value="bag">bag</option>
                          <option value="sc">sc</option>
                        </select>
                      </td>
                      <td style={{padding:"5px 6px"}}><input placeholder="Qtd." type="text" inputMode="decimal" value={newCompra.quantidade} onChange={e=>setNewCompra(p=>({...p,quantidade:e.target.value}))} style={{width:"100%",padding:"3px 5px",fontSize:11,border:"1px solid var(--t-bd-cccccc, #ccc)",borderRadius:3}}/></td>
                      <td style={{padding:"5px 6px"}}><input placeholder="Preço Unit." type="text" inputMode="decimal" value={newCompra.precoUnitario} onChange={e=>setNewCompra(p=>({...p,precoUnitario:e.target.value}))} style={{width:"100%",padding:"3px 5px",fontSize:11,border:"1px solid var(--t-bd-cccccc, #ccc)",borderRadius:3}}/></td>
                      <td style={{padding:"5px 6px",textAlign:"right",fontWeight:700,color:"var(--t-fg-00695c, #00695c)"}}>{(parseNumBR(newCompra.quantidade)||0)*(parseNumBR(newCompra.precoUnitario)||0) > 0 ? fmt((parseNumBR(newCompra.quantidade)||0)*(parseNumBR(newCompra.precoUnitario)||0)) : ""}</td>
                      <td style={{padding:"5px 6px"}}><input placeholder="Fornecedor" value={newCompra.fornecedor} onChange={e=>setNewCompra(p=>({...p,fornecedor:e.target.value}))} style={{width:"100%",padding:"3px 5px",fontSize:11,border:"1px solid var(--t-bd-cccccc, #ccc)",borderRadius:3}}/></td>
                      <td style={{padding:"5px 6px"}}><input placeholder="Vencimento" value={newCompra.obs} onChange={e=>setNewCompra(p=>({...p,obs:e.target.value}))} style={{width:"100%",padding:"3px 5px",fontSize:11,border:"1px solid var(--t-bd-cccccc, #ccc)",borderRadius:3}}/></td>
                      <td style={{padding:"5px 6px"}}>
                        <button onClick={submitCompra} style={{background:"#00695c",color:"#fff",border:"none",borderRadius:4,padding:"3px 8px",cursor:"pointer",fontSize:12,marginRight:3}}>✓</button>
                        <button onClick={()=>setAddingCompra(false)} style={{background:"var(--t-bg-eeeeee, #eee)",border:"none",borderRadius:4,padding:"3px 6px",cursor:"pointer",fontSize:12}}>✕</button>
                      </td>
                    </tr>
                  )}
                  {comprasRecordsFiltrados.length===0 && !addingCompra && (
                    <tr><td colSpan={9 + ((comprasCatSel||"").startsWith("Sementes")?1:0) + ((comprasRevendaSel||comprasVencSel)?1:0)} style={{padding:"20px",textAlign:"center",color:"var(--t-fg-bbbbbb, #bbb)",fontSize:12}}>
                      {comprasVencSel ? "Nenhuma compra com esse vencimento." : comprasRevendaSel ? "Nenhuma compra registrada dessa revenda ainda." : "Nenhuma compra registrada aqui ainda. Feche uma cotação ou lance manualmente."}
                    </td></tr>
                  )}
                </tbody>
              </table>
              </div>
            </div>

            {mediasSementesPorCultura.length>0 && (
              <div style={{background:"var(--t-bg-ffffff, #fff)",borderRadius:10,padding:"14px 18px",marginTop:14,boxShadow:"0 1px 4px rgba(0,0,0,0.08)"}}>
                <div style={{fontSize:12,fontWeight:700,color:"var(--t-fg-00695c, #00695c)",marginBottom:10,textTransform:"uppercase",letterSpacing:1}}>⚖️ Média de preço de sementes por cultura</div>
                <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fit,minmax(170px,1fr))",gap:10}}>
                  {mediasSementesPorCultura.map((m,i)=>(
                    <div key={m.label+m.cultura+i} style={{background:"var(--t-bg-e0f2f1, #e0f2f1)",borderRadius:8,padding:"10px 12px",borderLeft:"3px solid #00695c"}}>
                      <div style={{fontSize:12,fontWeight:700,color:"var(--t-fg-00695c, #00695c)",marginBottom:4}}>{m.cultura} <span style={{fontWeight:400,fontSize:10,color:"var(--t-fg-888888, #888)"}}>({m.label})</span></div>
                      <div style={{fontSize:15,fontWeight:800,color:"var(--t-fg-004d40, #004d40)"}}>{fmt(m.precoMedio)}/ha</div>
                      <div style={{fontSize:10,color:"var(--t-fg-888888, #888)",marginTop:2}}>{fmt(m.totalPago)} ÷ {fmtN(m.areaTotal,1)} ha</div>
                      <div style={{fontSize:9,color:"var(--t-fg-aaaaaa, #aaa)"}}>área da linha de Sementes</div>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </>)}
        </div>
      )}

      {/* ══════════════════════════════════════════════════════
          FORNECEDORES
      ══════════════════════════════════════════════════════ */}
      {appView==="fornecedores" && (()=>{
        const APP_URL = "https://gcagro-app.vercel.app";
        // Link direto pra tela de preenchimento daquela cotação específica, sem precisar de senha
        // de dono — o token na URL já identifica o fornecedor (ver parseFornecedorLink no topo do
        // arquivo). tipo = "adub"/"sem"/"ins", igual já é usado no resto do app.
        function whatsappLink(f, tipoLabel, tipo) {
          const link = `${APP_URL}/?token=${encodeURIComponent(f.token)}&tipo=${tipo}&safra=${fornecedoresSafra}`;
          const safraLabel = fornecedoresSafra==="verao" ? "Verão" : "Inverno";
          const msg = encodeURIComponent(`Olá ${f.nome}! 🌿\n\nGC Agro — Cotação de ${tipoLabel} (${safraLabel})\n\nAcesse o link abaixo pra preencher seu preço — já entra direto, sem senha:\n${link}`);
          return `https://wa.me/55${(f.telefone||"").replace(/\D/g,"")}?text=${msg}`;
        }
        const TABS = [["adub","🌱 Adubação",fornecedoresAdub],["ins","💊 Insumos",fornecedoresIns],["sem","🌾 Sementes",sementesFornecedores]];
        return (
          <div style={{padding:"16px"}}>
            <div style={{fontSize:20,fontWeight:800,color:"var(--t-fg-1a3a1a, #1a3a1a)",marginBottom:4}}>👥 Cadastro de Fornecedores</div>
            <div style={{fontSize:12,color:"var(--t-fg-666677, #667)",marginBottom:16}}>Gerencie os fornecedores de cada cotação. Cada um tem um token único para acessar sem precisar digitar o nome exato.</div>
            <div style={{display:"flex",gap:8,marginBottom:12,flexWrap:"wrap"}}>
              {TABS.map(([id,label])=>(
                <button key={id} onClick={()=>setFornecedoresTab(id)} style={{padding:"7px 16px",background:fornecedoresTab===id?"#1565C0":"var(--t-bg-ffffff, #fff)",border:`1px solid ${fornecedoresTab===id?"#1565C0":"var(--t-bd-dddddd, #ddd)"}`,borderRadius:20,color:fornecedoresTab===id?"#fff":"var(--t-fg-555555, #555)",fontSize:12,cursor:"pointer",fontWeight:fornecedoresTab===id?700:400}}>{label}</button>
              ))}
            </div>
            <div style={{display:"flex",alignItems:"center",gap:8,marginBottom:16}}>
              <span style={{fontSize:11,color:"var(--t-fg-888888, #888)",fontWeight:600}}>Convite de WhatsApp aponta pra cotação de:</span>
              {[["verao","☀️ Verão"],["inv","❄️ Inverno"]].map(([id,label])=>(
                <button key={id} onClick={()=>setFornecedoresSafra(id)} style={{padding:"4px 12px",background:fornecedoresSafra===id?"#1565C0":"var(--t-bg-eeeeee, #eee)",color:fornecedoresSafra===id?"#fff":"var(--t-fg-666666, #666)",border:"none",borderRadius:14,fontSize:11,fontWeight:700,cursor:"pointer"}}>{label}</button>
              ))}
            </div>
            {TABS.filter(([id])=>id===fornecedoresTab).map(([tipo,label,list])=>(
              <div key={tipo} style={{display:"grid",gap:10}}>
                {list.map((f,fi)=>(
                  <div key={fi} style={{background:"var(--t-bg-ffffff, #fff)",borderRadius:10,padding:"14px 16px",boxShadow:"0 1px 4px rgba(0,0,0,0.08)",display:"flex",alignItems:"center",gap:12,flexWrap:"wrap"}}>
                    <div style={{flex:2,minWidth:130}}>
                      <div style={{fontSize:10,color:"var(--t-fg-888888, #888)",marginBottom:3}}>NOME</div>
                      <input value={f.nome} onChange={e=>updateFornecedor(tipo,f.nome,"nome",e.target.value)}
                        style={{width:"100%",padding:"6px 8px",border:"1px solid var(--t-bd-dddddd, #ddd)",borderRadius:5,fontSize:13,fontWeight:600,outline:"none",boxSizing:"border-box"}}/>
                    </div>
                    <div style={{flex:2,minWidth:130}}>
                      <div style={{fontSize:10,color:"var(--t-fg-888888, #888)",marginBottom:3}}>TELEFONE (WhatsApp)</div>
                      <input value={f.telefone} onChange={e=>updateFornecedor(tipo,f.nome,"telefone",e.target.value)} placeholder="(xx) xxxxx-xxxx"
                        style={{width:"100%",padding:"6px 8px",border:"1px solid var(--t-bd-dddddd, #ddd)",borderRadius:5,fontSize:12,outline:"none",boxSizing:"border-box"}}/>
                    </div>
                    <div style={{minWidth:110}}>
                      <div style={{fontSize:10,color:"var(--t-fg-888888, #888)",marginBottom:3}}>TOKEN</div>
                      <div style={{display:"flex",gap:4}}>
                        <div style={{width:80,padding:"6px 8px",border:"1px solid var(--t-bd-dddddd, #ddd)",borderRadius:5,fontSize:12,fontFamily:"monospace",background:"var(--t-bg-f9f9f9, #f9f9f9)"}}>{f.token}</div>
                        <button onClick={()=>regenToken(tipo,f.nome)} title="Novo token"
                          style={{padding:"6px 8px",background:"var(--t-bg-f0f0f0, #f0f0f0)",border:"none",borderRadius:5,cursor:"pointer",fontSize:12}}>🔄</button>
                      </div>
                    </div>
                    <div style={{display:"flex",gap:8,alignItems:"flex-end"}}>
                      {f.telefone&&(
                        <a href={whatsappLink(f,label,tipo)} target="_blank" rel="noopener noreferrer"
                          style={{padding:"8px 12px",background:"#25D366",border:"none",borderRadius:6,color:"#fff",fontSize:11,fontWeight:700,cursor:"pointer",whiteSpace:"nowrap",marginTop:16,textDecoration:"none",display:"inline-block"}}>
                          📱 WhatsApp
                        </a>
                      )}
                      <button onClick={()=>removeFornecedor(tipo,f.nome)}
                        style={{padding:"8px 10px",background:"var(--t-bg-ffebee, #ffebee)",border:"none",borderRadius:6,color:"var(--t-fg-c62828, #c62828)",fontSize:12,cursor:"pointer",marginTop:16}}>✕</button>
                    </div>
                  </div>
                ))}
                <button onClick={()=>addFornecedor(tipo,`Novo Fornecedor ${list.length+1}`)}
                  style={{padding:"10px",background:"none",border:"2px dashed var(--t-bd-dddddd, #ddd)",borderRadius:10,color:"var(--t-fg-aaaaaa, #aaa)",fontSize:13,cursor:"pointer"}}>
                  + Adicionar Fornecedor
                </button>
              </div>
            ))}
          </div>
        );
      })()}

      {/* ══════════════════════════════════════════════════════
          SAFRAS
      ══════════════════════════════════════════════════════ */}
      {appView==="safras" && (
        <div style={{padding:"20px 16px"}}>
          <div style={{background:"var(--t-bg-ffffff, #fff)",borderRadius:12,padding:"20px",boxShadow:"0 2px 8px rgba(0,0,0,0.08)",marginBottom:20}}>
            <div style={{fontSize:18,fontWeight:800,color:"var(--t-fg-1a3a1a, #1a3a1a)",marginBottom:4}}>Safra Ativa</div>
            {editingSafraNome ? (
              <input autoFocus defaultValue={safraAtiva}
                onBlur={e=>{renomearSafraAtiva(e.target.value);setEditingSafraNome(false);}}
                onKeyDown={e=>{if(e.key==="Enter")e.target.blur();if(e.key==="Escape")setEditingSafraNome(false);}}
                style={{fontSize:28,fontWeight:800,color:"var(--t-fg-2e7d32, #2e7d32)",marginBottom:16,border:"2px solid #2e7d32",borderRadius:8,padding:"4px 8px",width:"100%",boxSizing:"border-box",outline:"none"}}/>
            ) : (
              <div onClick={()=>setEditingSafraNome(true)} style={{fontSize:28,fontWeight:800,color:"var(--t-fg-2e7d32, #2e7d32)",marginBottom:16,cursor:"pointer"}} title="Clique para corrigir o nome">
                {safraAtiva} <span style={{fontSize:14,color:"var(--t-fg-999999, #999)"}}>✏</span>
              </div>
            )}
            <div style={{display:"flex",gap:12,flexWrap:"wrap"}}>
              <button onClick={()=>setShowSafrasModal(true)} style={{padding:"12px 24px",background:"linear-gradient(135deg,#2e7d32,var(--t-bg-1b5e20, #1b5e20))",border:"none",borderRadius:8,color:"#fff",fontSize:14,fontWeight:700,cursor:"pointer"}}>
                🌱 Abrir Nova Safra
              </button>
            </div>
          </div>

          <div style={{fontSize:16,fontWeight:700,color:"var(--t-fg-333333, #333)",marginBottom:12}}>🗂️ SAFRAS — Arquivadas ({safrasArquivadas.length})</div>
          {safrasArquivadas.length===0 && <div style={{color:"var(--t-fg-999999, #999)",fontSize:13}}>Nenhuma safra arquivada ainda.</div>}
          {safrasArquivadas.map((s,i)=>(
            <div key={i} onClick={()=>{setViewingSafraIdx(i);setSafraDetailTab("prog_verao");}}
              style={{background:"var(--t-bg-ffffff, #fff)",borderRadius:10,padding:"16px 20px",boxShadow:"0 1px 4px rgba(0,0,0,0.08)",marginBottom:10,cursor:"pointer"}}>
              <div style={{display:"flex",justifyContent:"space-between",alignItems:"center"}}>
                <div>
                  <div style={{fontSize:16,fontWeight:700,color:"var(--t-fg-333333, #333)"}}>📁 {s.nome}</div>
                  <div style={{fontSize:12,color:"var(--t-fg-888888, #888)"}}>Arquivada em {s.dataArquivamento}</div>
                </div>
                <div style={{display:"flex",gap:8,alignItems:"center"}}>
                  <span style={{fontSize:11,padding:"4px 10px",background:"var(--t-bg-e8f5e9, #e8f5e9)",color:"var(--t-fg-2e7d32, #2e7d32)",borderRadius:12}}>
                    {Object.keys(s.dataVerao||{}).length} cult. verão / {Object.keys(s.dataInverno||{}).length} cult. inverno
                  </span>
                  <span style={{fontSize:11,padding:"4px 10px",background:"var(--t-bg-e3f2fd, #e3f2fd)",color:"var(--t-fg-1565c0, #1565C0)",borderRadius:12}}>
                    {(s.planVerao||[]).length} lotes verão / {(s.planSafrinha||[]).length} lotes inverno
                  </span>
                  <button onClick={e=>{e.stopPropagation();if(window.confirm(`Apagar definitivamente a safra arquivada "${s.nome}"? Essa ação não pode ser desfeita.`))setSafrasArquivadas(prev=>prev.filter((_,pi)=>pi!==i));}}
                    style={{background:"none",border:"none",color:"#e57373",cursor:"pointer",fontSize:16,padding:"2px 4px"}} title="Apagar safra arquivada">✕</button>
                </div>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* ══════════════════════════════════════════════════════
          BACKUP
      ══════════════════════════════════════════════════════ */}
      {appView==="backup" && (
        <div style={{padding:"20px 16px"}}>
          <div style={{fontSize:20,fontWeight:800,color:"var(--t-fg-1a3a1a, #1a3a1a)",marginBottom:16}}>💾 Backup dos Dados</div>

          {/* Estado das três camadas de proteção, em uma olhada */}
          {(()=>{
            const diasDown = diasDesde(ultimoDownloadBackup);
            const ultimaCopia = loadLS(KEY_ULTIMA_COPIA_FB, null);
            const atrasado = diasDown > DIAS_LEMBRETE_DOWNLOAD;
            return (
              <div style={{background:atrasado?"var(--t-bg-fff3e0, #fff3e0)":"var(--t-bg-ffffff, #fff)",border:atrasado?"1px solid #ffb74d":"none",borderRadius:12,padding:"14px 18px",boxShadow:"0 2px 8px rgba(0,0,0,0.08)",marginBottom:14,fontSize:13,color:"var(--t-fg-444444, #444)"}}>
                <div style={{fontWeight:700,marginBottom:8,color:atrasado?"var(--t-fg-e65100, #e65100)":"var(--t-fg-333333, #333)"}}>
                  {atrasado ? "⚠ Faz tempo que você não guarda uma cópia fora do app" : "🛡️ Proteção dos seus dados"}
                </div>
                <div style={{marginBottom:4}}>📥 <b>Arquivo baixado:</b> {ultimoDownloadBackup
                  ? `há ${Math.floor(diasDown)} dia(s)` : "nunca"} — protege até se der problema na nuvem.</div>
                <div style={{marginBottom:4}}>☁️ <b>Cópia automática no servidor:</b> {ultimaCopia
                  ? `há ${Math.floor(diasDesde(ultimaCopia))} dia(s)` : (fbDb ? "será feita ao abrir o app" : "indisponível (sem nuvem)")} — a cada {DIAS_COPIA_AUTOMATICA} dias, guardando as últimas {MAX_COPIAS_SERVIDOR}.</div>
                <div>↩️ <b>Pontos de retorno:</b> {snapshots.length} guardado(s) — gravados automaticamente antes de cada operação que apaga em massa.</div>
              </div>
            );
          })()}

          {/* Recuperar compras que sumiram — só acrescenta, nunca troca a lista inteira */}
          <div data-recuperar-compras="1" style={{background:"var(--t-bg-ffffff, #fff)",borderRadius:12,padding:"20px",boxShadow:"0 2px 8px rgba(0,0,0,0.08)",marginBottom:14,border:"1px solid var(--t-bd-c5cae9, #c5cae9)"}}>
            <div style={{fontSize:14,fontWeight:700,marginBottom:8}}>🔎 Recuperar compras que sumiram</div>
            <div style={{fontSize:12,color:"var(--t-fg-666666, #666)",marginBottom:10,lineHeight:1.5}}>
              Compara a lista de compras de agora com os pontos de retorno deste aparelho e com as cópias automáticas do servidor,
              e mostra só as compras que existiam lá e não existem mais aqui. <b>Recuperar só acrescenta</b> — nada do que está
              na lista hoje é apagado ou alterado.
            </div>
            {(()=>{
              // Como a lista está hoje, por safra e pasta — pra ver na hora se a compra "sumida" na
              // verdade só está em outra pasta de safra.
              const grupos = {};
              comprasRecords.forEach(r => {
                const k = (r.safra||"(sem safra)") + " · " + (r.categoria||"(sem pasta)");
                if (!grupos[k]) grupos[k] = { n:0, total:0 };
                grupos[k].n++; grupos[k].total += r.valorTotal||0;
              });
              const linhas = Object.entries(grupos).sort((a,b)=>a[0].localeCompare(b[0]));
              return (
                <div style={{fontSize:11,color:"var(--t-fg-555555, #555)",background:"var(--t-bg-f5f5f5, #f5f5f5)",borderRadius:6,padding:"8px 10px",marginBottom:10}}>
                  <b>Hoje a lista tem {comprasRecords.length} compra(s):</b>
                  {linhas.length===0 ? " nenhuma." : linhas.map(([k,g])=>(
                    <div key={k}>{k}: {g.n} · {fmt(g.total)}</div>
                  ))}
                </div>
              );
            })()}
            {!recuperacao && (
              <div style={{display:"flex",gap:8,flexWrap:"wrap",alignItems:"center"}}>
                <button onClick={procurarComprasSumidas}
                  style={{padding:"8px 16px",background:"#3949ab",border:"none",borderRadius:6,color:"#fff",fontSize:12,fontWeight:700,cursor:"pointer"}}>🔎 Procurar compras sumidas</button>
                <label style={{padding:"7px 14px",background:"var(--t-bg-e8eaf6, #e8eaf6)",borderRadius:6,color:"var(--t-fg-3949ab, #3949ab)",fontSize:12,fontWeight:700,cursor:"pointer"}}>
                  📂 Usar também um arquivo de backup baixado
                  <input type="file" accept=".json,application/json" onChange={lerBackupPraRecuperar} style={{display:"none"}}/>
                </label>
                {arquivosRecuperacao.length>0 && <span style={{fontSize:11,color:"var(--t-fg-3949ab, #3949ab)"}}>{arquivosRecuperacao.length} arquivo(s) carregado(s)</span>}
              </div>
            )}
            {recuperacao && recuperacao.carregando && <div style={{fontSize:12,color:"var(--t-fg-3949ab, #3949ab)"}}>Procurando nas cópias…</div>}
            {recuperacao && !recuperacao.carregando && (()=>{
              const { itens, marcados } = recuperacao;
              const alternar = chaves => setRecuperacao(r => {
                const m = new Set(r.marcados);
                const todosMarcados = chaves.every(c => m.has(c));
                chaves.forEach(c => todosMarcados ? m.delete(c) : m.add(c));
                return { ...r, marcados:m };
              });
              const grupos = {};
              itens.forEach(i => {
                const k = (i.rec.safra||"(sem safra)") + " · " + (i.rec.categoria||"(sem pasta)");
                (grupos[k] = grupos[k] || []).push(i);
              });
              const nMarcados = itens.filter(i=>marcados.has(i.chave)).length;
              return (
                <div>
                  <div style={{fontSize:11,color:"var(--t-fg-888888, #888)",marginBottom:8}}>
                    Fontes lidas: {recuperacao.fontesLocais} ponto(s) de retorno deste aparelho · {recuperacao.fontesServidor} cópia(s) do servidor
                    {recuperacao.erroServidor && <div style={{color:"var(--t-fg-c62828, #c62828)"}}>{recuperacao.erroServidor}</div>}
                  </div>
                  {itens.length===0 ? (
                    <div style={{fontSize:12,color:"var(--t-fg-2e7d32, #2e7d32)",fontWeight:600,marginBottom:8}}>Nenhuma compra sumida encontrada nessas cópias.</div>
                  ) : Object.entries(grupos).sort((a,b)=>a[0].localeCompare(b[0])).map(([k, lista]) => {
                    const chaves = lista.map(i=>i.chave);
                    const tudo = chaves.every(c=>marcados.has(c));
                    return (
                      <div key={k} style={{border:"1px solid var(--t-bd-e0e0e0, #e0e0e0)",borderRadius:8,marginBottom:8,overflow:"hidden"}}>
                        <label style={{display:"flex",alignItems:"center",gap:8,padding:"7px 10px",background:"var(--t-bg-e8eaf6, #e8eaf6)",fontSize:12,fontWeight:700,color:"var(--t-fg-283593, #283593)",cursor:"pointer"}}>
                          <input type="checkbox" checked={tudo} onChange={()=>alternar(chaves)}/>
                          {k} — {lista.length} compra(s) · {fmt(lista.reduce((s,i)=>s+(i.rec.valorTotal||0),0))}
                        </label>
                        {lista.map(i=>(
                          <label key={i.chave} style={{display:"flex",alignItems:"flex-start",gap:8,padding:"5px 10px",fontSize:11,borderTop:"1px solid var(--t-bd-f0f0f0, #f0f0f0)",cursor:"pointer"}}>
                            <input type="checkbox" checked={marcados.has(i.chave)} onChange={()=>alternar([i.chave])} style={{marginTop:2}}/>
                            <span style={{flex:1}}>
                              <b>{i.rec.produto}</b> — {fmtQtd(i.rec.quantidade||0)} {i.rec.unidade} · {fmt(i.rec.valorTotal||0)}{i.rec.fornecedor?` · ${i.rec.fornecedor}`:""}
                              <span style={{display:"block",color:"var(--t-fg-999999, #999)",fontSize:10}}>encontrada em: {i.fonte}</span>
                            </span>
                          </label>
                        ))}
                      </div>
                    );
                  })}
                  <div style={{display:"flex",gap:8,flexWrap:"wrap",marginTop:6}}>
                    {itens.length>0 && (
                      <button onClick={recuperarComprasMarcadas} disabled={!nMarcados}
                        style={{padding:"8px 16px",background:"#2e7d32",border:"none",borderRadius:6,color:"#fff",fontSize:12,fontWeight:700,cursor:nMarcados?"pointer":"default",opacity:nMarcados?1:0.5}}>✓ Recuperar {nMarcados} compra(s)</button>
                    )}
                    <button onClick={()=>setRecuperacao(null)}
                      style={{padding:"8px 14px",background:"var(--t-bg-eeeeee, #eee)",border:"none",borderRadius:6,fontSize:12,cursor:"pointer"}}>Fechar</button>
                  </div>
                </div>
              );
            })()}
          </div>

          {/* Desfazer uma operação em massa */}
          <div style={{background:"var(--t-bg-ffffff, #fff)",borderRadius:12,padding:"20px",boxShadow:"0 2px 8px rgba(0,0,0,0.08)",marginBottom:14}}>
            <div style={{fontSize:14,fontWeight:700,marginBottom:8}}>↩️ Desfazer operação em massa</div>
            <div style={{fontSize:12,color:"var(--t-fg-666666, #666)",marginBottom:12}}>
              Antes de cada operação que apaga ou sobrescreve vários registros de uma vez — limpar categoria, importar substituindo,
              limpar ingredientes ativos, atualizar custo, limpar cotação, remover cultura — o app guarda como estava.
              Restaurar traz de volta só o que aquela operação mexeu. Guarda os últimos {MAX_SNAPSHOTS}.
            </div>
            {snapshots.length===0
              ? <div style={{fontSize:12,color:"var(--t-fg-999999, #999)"}}>Nenhuma operação em massa feita ainda.</div>
              : (
                <div style={{display:"flex",flexDirection:"column",gap:8}}>
                  {snapshots.map(s=>(
                    <div key={s.id} style={{display:"flex",alignItems:"center",justifyContent:"space-between",gap:10,padding:"9px 12px",background:"var(--t-bg-fafafa, #fafafa)",borderRadius:8,flexWrap:"wrap"}}>
                      <div style={{minWidth:0}}>
                        <div style={{fontSize:13,fontWeight:600,color:"var(--t-fg-333333, #333)"}}>{s.descricao}</div>
                        <div style={{fontSize:11,color:"var(--t-fg-999999, #999)"}}>{new Date(s.quando).toLocaleString("pt-BR")}</div>
                      </div>
                      <button onClick={()=>restaurarSnapshot(s.id)}
                        style={{padding:"6px 14px",background:"var(--t-bg-e8eaf6, #e8eaf6)",border:"none",borderRadius:6,color:"var(--t-fg-3949ab, #3949ab)",fontSize:12,fontWeight:700,cursor:"pointer"}}>↩ Restaurar</button>
                    </div>
                  ))}
                  <button onClick={()=>{ if(window.confirm("Descartar os pontos de retorno guardados?")) setSnapshots([]); }}
                    style={{alignSelf:"flex-start",marginTop:4,padding:"5px 12px",background:"none",border:"1px solid var(--t-bd-dddddd, #ddd)",borderRadius:6,color:"var(--t-fg-888888, #888)",fontSize:11,cursor:"pointer"}}>Descartar todos</button>
                </div>
              )}
          </div>
          <div style={{background:"var(--t-bg-ffffff, #fff)",borderRadius:12,padding:"20px",boxShadow:"0 2px 8px rgba(0,0,0,0.08)",marginBottom:14}}>
            <div style={{fontSize:14,fontWeight:700,marginBottom:8}}>📤 Exportar Backup</div>
            <div style={{fontSize:12,color:"var(--t-fg-666666, #666)",marginBottom:14}}>Salva todos os dados do app (programação, cotações, colheita, vendas, compras, planejamento, safras) em um arquivo JSON. Guarde no Google Drive, OneDrive ou onde preferir.</div>
            <button onClick={exportarBackup} style={{padding:"12px 24px",background:"linear-gradient(135deg,#2e7d32,var(--t-bg-1b5e20, #1b5e20))",border:"none",borderRadius:8,color:"#fff",fontSize:14,fontWeight:700,cursor:"pointer"}}>
              💾 Baixar Backup
            </button>
          </div>
          <div style={{background:"var(--t-bg-ffffff, #fff)",borderRadius:12,padding:"20px",boxShadow:"0 2px 8px rgba(0,0,0,0.08)"}}>
            <div style={{fontSize:14,fontWeight:700,marginBottom:8}}>📥 Importar Backup</div>
            <div style={{fontSize:12,color:"#e57373",marginBottom:14}}>⚠ Atenção: substituirá todos os dados atuais deste aparelho (e, se o Firebase estiver conectado, também os dados de cotação na nuvem).</div>
            <label style={{padding:"12px 24px",background:"#1565C0",border:"none",borderRadius:8,color:"#fff",fontSize:14,fontWeight:700,cursor:"pointer",display:"inline-block"}}>
              📂 Selecionar Arquivo
              <input type="file" accept=".json" onChange={importarBackup} style={{display:"none"}}/>
            </label>
            {backupMsg && <div style={{marginTop:12,fontSize:12,color:backupMsg.ok?"var(--t-fg-2e7d32, #2e7d32)":"var(--t-fg-c62828, #c62828)",fontWeight:700}}>{backupMsg.texto}</div>}
          </div>
        </div>
      )}

      {/* ══════════════════════════════════════════════════════
          MODAL: NOVA SAFRA
      ══════════════════════════════════════════════════════ */}
      {showSafrasModal && (()=>{
        const nome = novaSafraNome, setNome = setNovaSafraNome;
        return (
          <div style={{position:"fixed",inset:0,background:"rgba(0,0,0,0.5)",display:"flex",alignItems:"center",justifyContent:"center",zIndex:1000}}>
            <div style={{background:"var(--t-bg-ffffff, #fff)",borderRadius:14,padding:"32px",width:400,boxShadow:"0 24px 80px rgba(0,0,0,0.3)"}}>
              <div style={{fontSize:20,fontWeight:800,color:"var(--t-fg-1a3a1a, #1a3a1a)",marginBottom:6}}>Abrir Nova Safra</div>
              <div style={{fontSize:13,color:"var(--t-fg-666666, #666)",marginBottom:20}}>A safra atual <strong>{safraAtiva}</strong> será arquivada. A estrutura de produtos será copiada como base.</div>
              <input value={nome} onChange={e=>setNome(e.target.value)} placeholder="Ex: Verão 26/27"
                style={{width:"100%",padding:"12px 14px",border:"2px solid var(--t-bd-e0e0e0, #e0e0e0)",borderRadius:8,fontSize:14,outline:"none",boxSizing:"border-box",marginBottom:16}}/>
              <div style={{display:"flex",gap:10}}>
                <button onClick={()=>{if(nome.trim()){novaSafra(nome.trim());setNovaSafraNome("");}}} disabled={!nome.trim()}
                  style={{flex:1,padding:"12px",background:nome.trim()?"linear-gradient(135deg,#2e7d32,var(--t-bg-1b5e20, #1b5e20))":"var(--t-bg-cccccc, #ccc)",border:"none",borderRadius:8,color:"#fff",fontSize:14,fontWeight:700,cursor:nome.trim()?"pointer":"not-allowed"}}>
                  Arquivar e Abrir Nova
                </button>
                <button onClick={()=>{setShowSafrasModal(false);setNovaSafraNome("");}} style={{padding:"12px 20px",background:"var(--t-bg-f5f5f5, #f5f5f5)",border:"none",borderRadius:8,fontSize:14,cursor:"pointer"}}>Cancelar</button>
              </div>
            </div>
          </div>
        );
      })()}

      {/* ══════════════════════════════════════════════════════
          MODAL: DETALHE DE SAFRA ARQUIVADA
      ══════════════════════════════════════════════════════ */}
      {viewingSafraIdx!==null && (()=>{
        const s = safrasArquivadas[viewingSafraIdx];
        if (!s) return null;
        const isProg = safraDetailTab.startsWith("prog_");
        const isPlan = safraDetailTab.startsWith("plan_");
        const isCompras = safraDetailTab==="compras";
        const isVendas = safraDetailTab==="vendas";
        const progData = safraDetailTab==="prog_verao" ? (s.dataVerao||{}) : (s.dataInverno||{});
        const planData = safraDetailTab==="plan_verao" ? (s.planVerao||[]) : (s.planSafrinha||[]);
        // Compras/Vendas não são copiadas pro arquivo — já guardam a safra em cada registro,
        // então buscamos ao vivo pra sempre refletir edições feitas depois do arquivamento.
        const comprasDaSafra = comprasRecords.filter(r=>r.safra===s.nome);
        const vendasDaSafra = vendasRecords.filter(r=>r.safra===s.nome);
        const TABS = [["prog_verao","🌱 Programação Verão"],["prog_inv","🌾 Programação Inverno"],["plan_verao","🗺️ Planejamento Verão"],["plan_inv","🗺️ Planejamento Inverno"],["compras","🛒 Compras"],["vendas","💰 Vendas"]];
        return (
          <div style={{position:"fixed",inset:0,background:"rgba(0,0,0,0.5)",display:"flex",alignItems:"center",justifyContent:"center",zIndex:1000,padding:20}}>
            <div style={{background:"var(--t-bg-ffffff, #fff)",borderRadius:14,padding:"24px",width:"min(1000px,95vw)",maxHeight:"90vh",overflowY:"auto",boxShadow:"0 24px 80px rgba(0,0,0,0.3)"}}>
              <div style={{display:"flex",justifyContent:"space-between",alignItems:"flex-start",marginBottom:6}}>
                <div>
                  <div style={{fontSize:20,fontWeight:800,color:"var(--t-fg-1a3a1a, #1a3a1a)"}}>📁 {s.nome}</div>
                  <div style={{fontSize:12,color:"var(--t-fg-888888, #888)"}}>Arquivada em {s.dataArquivamento} — somente leitura</div>
                </div>
                <button onClick={()=>setViewingSafraIdx(null)} style={{padding:"8px 14px",background:"var(--t-bg-f5f5f5, #f5f5f5)",border:"none",borderRadius:8,fontSize:13,cursor:"pointer"}}>Fechar ✕</button>
              </div>
              <div style={{display:"flex",gap:4,flexWrap:"wrap",margin:"14px 0",borderBottom:"1px solid var(--t-bd-eeeeee, #eee)",paddingBottom:10}}>
                {TABS.map(([t,l])=>(
                  <button key={t} onClick={()=>setSafraDetailTab(t)} style={{padding:"7px 14px",background:safraDetailTab===t?"#2e7d32":"var(--t-bg-f5f5f5, #f5f5f5)",border:"none",borderRadius:6,color:safraDetailTab===t?"#fff":"var(--t-fg-555555, #555)",fontSize:12,fontWeight:600,cursor:"pointer"}}>{l}</button>
                ))}
              </div>

              {isProg && (
                Object.keys(progData).length===0 ? <div style={{color:"var(--t-fg-999999, #999)",fontSize:13,padding:20,textAlign:"center"}}>Nenhuma cultura registrada.</div> : (
                  <div style={{display:"flex",flexDirection:"column",gap:8}}>
                    {Object.entries(progData).map(([nome,c])=>{
                      const t = calcCultureTotals(c);
                      const key = safraDetailTab+"|"+nome;
                      const open = !!expandedArqCulturas[key];
                      return (
                        <div key={nome} style={{border:"1px solid var(--t-bd-eeeeee, #eee)",borderRadius:8,padding:"10px 14px",opacity:c.ativo?1:0.5}}>
                          <div onClick={()=>setExpandedArqCulturas(p=>({...p,[key]:!open}))} style={{display:"flex",justifyContent:"space-between",flexWrap:"wrap",gap:8,cursor:"pointer"}}>
                            <div style={{fontWeight:700,fontSize:14,color:"var(--t-fg-1a3a1a, #1a3a1a)"}}>{open?"▼":"▶"} {nome} {!c.ativo && "(inativa)"}</div>
                            <div style={{fontSize:12,color:"var(--t-fg-666666, #666)"}}>{fmtN(c.area)} ha · {(c.categories||[]).length} categorias · {fmt(t.total)}/ha</div>
                          </div>
                          {open && (
                            <div style={{marginTop:10,display:"flex",flexDirection:"column",gap:10}}>
                              {(c.categories||[]).map((cat,catIdx)=>{
                                const isTSarq = cat.name==="TS";
                                const isSementesArq = cat.name==="Sementes";
                                const showIAarq = CAT_IA.has(cat.name);
                                return (
                                  <div key={catIdx}>
                                    <div style={{fontSize:11,fontWeight:700,color:"var(--t-fg-555555, #555)",marginBottom:4}}>{CAT_ICONS[cat.name]||"📦"} {cat.name}</div>
                                    <div style={{overflowX:"auto"}}>
                                      <table style={{width:"100%",borderCollapse:"collapse",fontSize:11}}>
                                        <thead>
                                          <tr style={{background:"var(--t-bg-f5f5f5, #f5f5f5)"}}>
                                            {["Produto",...(showIAarq?["I.A."]:[]),"Dose",...(isTSarq?["Kg sem./ha"]:[]),"Área(ha)","Qtd","Fase","Ref.(R$)","Compra(R$)","Total","Revenda","Venc."].map(h=>(
                                              <th key={h} style={{padding:"5px 7px",textAlign:["Produto","Fase","Revenda","Venc."].includes(h)?"left":"right",color:"var(--t-fg-888888, #888)",fontSize:9,textTransform:"uppercase",letterSpacing:1,whiteSpace:"nowrap"}}>{h}</th>
                                            ))}
                                          </tr>
                                        </thead>
                                        <tbody>
                                          {(cat.products||[]).map((p,pi)=>{
                                            const qtd = isTSarq ? calcQtdTS(p,c) : isSementesArq ? (p.qtd||0) : (p.dose>0?p.dose*p.area:p.area);
                                            const preco = precoEfetivo(p);
                                            return (
                                              <tr key={pi} style={{background:pi%2===0?"var(--t-bg-ffffff, #fff)":"var(--t-bg-fafafa, #fafafa)"}}>
                                                <td style={{padding:"4px 7px",fontWeight:600}}>{p.produto}</td>
                                                {showIAarq && <td style={{padding:"4px 7px",textAlign:"right",color:"var(--t-fg-888888, #888)"}}>{p.ingrediente_ativo||"—"}</td>}
                                                <td style={{padding:"4px 7px",textAlign:"right"}}>{fmtN(p.dose,3)}</td>
                                                {isTSarq && <td style={{padding:"4px 7px",textAlign:"right"}}>{fmtN(p.kgHa||c.kgSemente||0,1)}</td>}
                                                <td style={{padding:"4px 7px",textAlign:"right"}}>{fmtN(p.area,1)}</td>
                                                <td style={{padding:"4px 7px",textAlign:"right",color:"var(--t-fg-666666, #666)"}}>{fmtN(qtd,1)}</td>
                                                <td style={{padding:"4px 7px",color:"var(--t-fg-888888, #888)"}}>{p.fase}</td>
                                                <td style={{padding:"4px 7px",textAlign:"right"}}>{fmt(p.preco_unit)}</td>
                                                <td style={{padding:"4px 7px",textAlign:"right"}}>{p.preco_compra>0?fmt(p.preco_compra):"—"}</td>
                                                <td style={{padding:"4px 7px",textAlign:"right",fontWeight:700}}>{fmt(qtd*preco)}</td>
                                                <td style={{padding:"4px 7px",color:"var(--t-fg-888888, #888)"}}>{p.revenda}</td>
                                                <td style={{padding:"4px 7px",color:"var(--t-fg-888888, #888)",fontSize:10}}>{p.vencimento}</td>
                                              </tr>
                                            );
                                          })}
                                        </tbody>
                                      </table>
                                    </div>
                                  </div>
                                );
                              })}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )
              )}

              {isPlan && (
                planData.length===0 ? <div style={{color:"var(--t-fg-999999, #999)",fontSize:13,padding:20,textAlign:"center"}}>Nenhum lote registrado.</div> : (
                  <div style={{overflowX:"auto"}}>
                    <table style={{width:"100%",borderCollapse:"collapse",fontSize:12}}>
                      <thead>
                        <tr style={{background:"var(--t-bg-f5f5f5, #f5f5f5)"}}>
                          {["Lote","Área (ha)","Cultura","Variedade","População","Data Plantio","Prev. Colheita","Obs"].map(h=>(
                            <th key={h} style={{padding:"7px 9px",textAlign:"left",color:"var(--t-fg-666666, #666)",fontSize:10,textTransform:"uppercase",letterSpacing:1,whiteSpace:"nowrap"}}>{h}</th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {planData.map((r,i)=>(
                          <tr key={r.id||i} style={{background:i%2===0?"var(--t-bg-ffffff, #fff)":"var(--t-bg-fafafa, #fafafa)"}}>
                            <td style={{padding:"6px 9px"}}>{r.lote}</td>
                            <td style={{padding:"6px 9px"}}>{fmtN(r.area)}</td>
                            <td style={{padding:"6px 9px"}}>{r.cultura}</td>
                            <td style={{padding:"6px 9px"}}>{r.variedade}</td>
                            <td style={{padding:"6px 9px"}}>{r.populacao}</td>
                            <td style={{padding:"6px 9px"}}>{r.dataPlantio}</td>
                            <td style={{padding:"6px 9px"}}>{r.previsaoColheita}</td>
                            <td style={{padding:"6px 9px",color:"var(--t-fg-888888, #888)"}}>{r.obs}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )
              )}

              {isCompras && (
                comprasDaSafra.length===0 ? <div style={{color:"var(--t-fg-999999, #999)",fontSize:13,padding:20,textAlign:"center"}}>Nenhuma compra registrada nesta safra.</div> : (
                  <div style={{overflowX:"auto"}}>
                    <table style={{width:"100%",borderCollapse:"collapse",fontSize:12}}>
                      <thead>
                        <tr style={{background:"var(--t-bg-f5f5f5, #f5f5f5)"}}>
                          {["Data","Categoria","Produto","Qtd.","Preço Unit.","Total","Fornecedor"].map(h=>(
                            <th key={h} style={{padding:"7px 9px",textAlign:"left",color:"var(--t-fg-666666, #666)",fontSize:10,textTransform:"uppercase",letterSpacing:1,whiteSpace:"nowrap"}}>{h}</th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {comprasDaSafra.map(r=>(
                          <tr key={r.id} style={{background:"var(--t-bg-ffffff, #fff)"}}>
                            <td style={{padding:"6px 9px"}}>{r.data}</td>
                            <td style={{padding:"6px 9px"}}>{r.categoria}</td>
                            <td style={{padding:"6px 9px",fontWeight:600}}>{r.produto}</td>
                            <td style={{padding:"6px 9px"}}>{fmtQtd(r.quantidade)} {r.unidade}</td>
                            <td style={{padding:"6px 9px"}}>{fmt(r.precoUnitario)}</td>
                            <td style={{padding:"6px 9px",fontWeight:700,color:"var(--t-fg-00695c, #00695c)"}}>{fmt(r.valorTotal)}</td>
                            <td style={{padding:"6px 9px"}}>{r.fornecedor}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )
              )}

              {isVendas && (
                vendasDaSafra.length===0 ? <div style={{color:"var(--t-fg-999999, #999)",fontSize:13,padding:20,textAlign:"center"}}>Nenhuma venda registrada nesta safra.</div> : (
                  <div style={{overflowX:"auto"}}>
                    <table style={{width:"100%",borderCollapse:"collapse",fontSize:12}}>
                      <thead>
                        <tr style={{background:"var(--t-bg-f5f5f5, #f5f5f5)"}}>
                          {["Cultura","Qtd.","Preço","Total","Comprador","Dt. Entrega","Dt. Pagamento"].map(h=>(
                            <th key={h} style={{padding:"7px 9px",textAlign:"left",color:"var(--t-fg-666666, #666)",fontSize:10,textTransform:"uppercase",letterSpacing:1,whiteSpace:"nowrap"}}>{h}</th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {vendasDaSafra.map(r=>(
                          <tr key={r.id} style={{background:"var(--t-bg-ffffff, #fff)"}}>
                            <td style={{padding:"6px 9px",fontWeight:600}}>{r.cultura}</td>
                            <td style={{padding:"6px 9px"}}>{fmtQtd(r.qtd)} {r.unidade}</td>
                            <td style={{padding:"6px 9px"}}>{fmt(r.preco)}</td>
                            <td style={{padding:"6px 9px",fontWeight:700,color:"var(--t-fg-00695c, #00695c)"}}>{fmt((r.qtd||0)*(r.preco||0))}</td>
                            <td style={{padding:"6px 9px"}}>{r.comprador}</td>
                            <td style={{padding:"6px 9px"}}>{r.dataEntrega}</td>
                            <td style={{padding:"6px 9px"}}>{r.dataPagamento}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )
              )}
            </div>
          </div>
        );
      })()}

      {/* ══════════════════════════════════════════════════════
          MODAL: IMPORTAR PRODUTOS DE OUTRA CULTURA
      ══════════════════════════════════════════════════════ */}
      {showImportModal && (()=>{
        const outraData = isVerao ? dataInverno : dataVerao;
        const outras = [
          ...Object.keys(data).filter(nome=>nome!==activeCulture).map(nome=>({ nome, c:data[nome], outraSafra:false })),
          ...Object.keys(outraData||{}).map(nome=>({ nome, c:outraData[nome], outraSafra:true })),
        ].filter(o => o.c && typeof o.c === "object");
        return (
          <div style={{position:"fixed",inset:0,background:"rgba(0,0,0,0.5)",display:"flex",alignItems:"center",justifyContent:"center",zIndex:1000}}>
            <div style={{background:"var(--t-bg-ffffff, #fff)",borderRadius:14,padding:"24px",width:440,maxWidth:"calc(100vw - 32px)",boxSizing:"border-box",boxShadow:"0 24px 80px rgba(0,0,0,0.3)"}}>
              <div style={{fontSize:20,fontWeight:800,color:"var(--t-fg-1a3a1a, #1a3a1a)",marginBottom:6}}>📥 Importar para {activeCulture}</div>
              <div style={{fontSize:13,color:"var(--t-fg-666666, #666)",marginBottom:14}}>Copie os produtos de outra cultura do app (Verão ou Inverno) ou de uma planilha. Produto com o mesmo nome não é duplicado.</div>
              <button data-importar-planilha onClick={()=>{setShowImportModal(false);setShowImportProg(true);setImportProgPreview(null);setImportProgErro("");}}
                style={{width:"100%",textAlign:"left",padding:"10px 14px",background:"var(--t-bg-ede7f6, #ede7f6)",border:"1px solid var(--t-bd-d1c4e9, #d1c4e9)",borderRadius:8,cursor:"pointer",marginBottom:14}}>
                <div style={{fontWeight:700,fontSize:14,color:"var(--t-fg-5e35b1, #5e35b1)"}}>📄 De uma planilha (Excel)</div>
                <div style={{fontSize:12,color:"var(--t-fg-888888, #888)"}}>Por exemplo a programação exportada de outro app</div>
              </button>
              {(()=>{
                // Mesma cultura em safras arquivadas (a mais recente primeiro).
                const anteriores = [...(safrasArquivadas||[])].reverse().map(arq => {
                  const ant = culturaDaSafraAnterior(activeCulture, [arq], isVerao);
                  if (!ant) return null;
                  const n = (ant.cultura.categories||[]).reduce((s,c)=>s+(c.products||[]).length,0);
                  return { safra: arq.nome, cultura: ant.cultura, n };
                }).filter(Boolean);
                if (!anteriores.length) return null;
                return (<>
                  <div style={{fontSize:11,fontWeight:700,color:"var(--t-fg-888888, #888)",textTransform:"uppercase",letterSpacing:0.5,marginBottom:6}}>{activeCulture} de safra anterior</div>
                  <div style={{display:"flex",flexDirection:"column",gap:8,marginBottom:14}}>
                    {anteriores.map(a=>(
                      <button key={a.safra} data-importar-safra={a.safra} onClick={()=>importarProdutosDeCultura(activeCulture+" ("+a.safra+")", false, a.cultura)}
                        style={{textAlign:"left",padding:"10px 14px",background:"var(--t-bg-fff3e0, #fff3e0)",border:"1px solid var(--t-bd-ffcc80, #ffcc80)",borderRadius:8,cursor:"pointer"}}>
                        <div style={{fontWeight:700,fontSize:14,color:"var(--t-fg-e65100, #e65100)"}}>🗂️ {activeCulture} — Safra {a.safra}</div>
                        <div style={{fontSize:12,color:"var(--t-fg-888888, #888)"}}>{a.n} produtos · sem preços de compra</div>
                      </button>
                    ))}
                  </div>
                </>);
              })()}
              <div style={{fontSize:11,fontWeight:700,color:"var(--t-fg-888888, #888)",textTransform:"uppercase",letterSpacing:0.5,marginBottom:6}}>De outra cultura do app</div>
              {(data[activeCulture]?.categories||[]).reduce((s,c)=>s+(c.products||[]).length,0)>0 && (
                <label data-importar-substituir style={{display:"flex",alignItems:"flex-start",gap:8,padding:"8px 10px",background:importCultSubstituir?"var(--t-bg-fff3e0, #fff3e0)":"var(--t-bg-f7f7f7, #f7f7f7)",borderRadius:6,marginBottom:8,cursor:"pointer"}}>
                  <input type="checkbox" checked={importCultSubstituir} onChange={e=>setImportCultSubstituir(e.target.checked)} style={{marginTop:2}}/>
                  <span style={{fontSize:12,color:importCultSubstituir?"var(--t-fg-e65100, #e65100)":"var(--t-fg-555555, #555)"}}>
                    <b>Apagar os {(data[activeCulture]?.categories||[]).reduce((s,c)=>s+(c.products||[]).length,0)} produto(s) que já estão em {activeCulture}</b> antes de importar (pra não ficar duplicado). Dá pra desfazer em Backup.
                  </span>
                </label>
              )}
              <div style={{display:"flex",flexDirection:"column",gap:8,maxHeight:320,overflowY:"auto",marginBottom:16}}>
                {outras.map(({nome, c, outraSafra})=>{
                  const cats = Array.isArray(c.categories) ? c.categories : Object.values(c.categories||{});
                  const nProdutos = cats.reduce((s,cat)=>s+(Array.isArray(cat&&cat.products) ? cat.products : Object.values((cat&&cat.products)||{})).length,0);
                  return (
                    <button key={(outraSafra?"o:":"")+nome} data-importar-de={(outraSafra?(isVerao?"Inverno":"Verão"):(isVerao?"Verão":"Inverno"))+":"+nome} onClick={()=>importarProdutosDeCultura(nome, outraSafra)} disabled={!nProdutos}
                      style={{textAlign:"left",padding:"10px 14px",background:nProdutos?"var(--t-bg-f5f5f5, #f5f5f5)":"var(--t-bg-fafafa, #fafafa)",border:"1px solid var(--t-bd-e0e0e0, #e0e0e0)",borderRadius:8,cursor:nProdutos?"pointer":"not-allowed",opacity:nProdutos?1:0.5}}>
                      <div style={{fontWeight:700,fontSize:14,color:"var(--t-fg-1a3a1a, #1a3a1a)"}}>{nome} <span style={{fontWeight:600,fontSize:11,color:outraSafra?"var(--t-fg-e65100, #e65100)":"var(--t-fg-2e7d32, #2e7d32)",background:outraSafra?"var(--t-bg-fff3e0, #fff3e0)":"var(--t-bg-e8f5e9, #e8f5e9)",borderRadius:4,padding:"1px 6px",marginLeft:4}}>{outraSafra?(isVerao?"Inverno":"Verão"):(isVerao?"Verão":"Inverno")}</span> {!c.ativo && <span style={{fontWeight:400,color:"var(--t-fg-999999, #999)"}}>(inativo)</span>}</div>
                      <div style={{fontSize:12,color:"var(--t-fg-888888, #888)"}}>{cats.length} categorias · {nProdutos} produtos</div>
                    </button>
                  );
                })}
                {outras.length===0 && <div style={{fontSize:13,color:"var(--t-fg-999999, #999)",textAlign:"center",padding:20}}>Nenhuma outra cultura disponível.</div>}
              </div>
              <button onClick={()=>{setShowImportModal(false);setImportCultSubstituir(false);}} style={{width:"100%",padding:"12px",background:"var(--t-bg-f5f5f5, #f5f5f5)",border:"none",borderRadius:8,fontSize:14,cursor:"pointer"}}>Cancelar</button>
            </div>
          </div>
        );
      })()}

      {/* ══════════════════════════════════════════════════════
          MODAL: IMPORTAR PRODUTOS DA PROGRAMAÇÃO (PLANILHA)
      ══════════════════════════════════════════════════════ */}
      {showImportProg && (
        <div style={{position:"fixed",inset:0,background:"rgba(0,0,0,0.45)",display:"flex",alignItems:"center",justifyContent:"center",zIndex:1000,padding:16}}>
          <div style={{background:"var(--t-bg-ffffff, #fff)",borderRadius:10,padding:20,maxWidth:920,width:"100%",maxHeight:"85vh",display:"flex",flexDirection:"column"}}>
            <div style={{fontWeight:700,fontSize:15,color:"var(--t-fg-5e35b1, #5e35b1)",marginBottom:6}}>📄 Importar produtos de planilha</div>
            <div style={{fontSize:12,color:"var(--t-fg-666666, #666)",marginBottom:12}}>
              Colunas aceitas: <b>Cultura</b>, <b>Categoria</b>, <b>Produto</b>, <b>Ingrediente Ativo</b>, <b>Dose</b>, <b>Área</b>, <b>Qtd</b>, <b>Unidade</b>, <b>Fase</b>, <b>Obs</b> e <b>Preço</b> — só Produto é obrigatório.
              Maiúscula, acento e underline não importam. Sem coluna Cultura, tudo entra em <b>{activeCulture}</b>; sem Área, usa a área da cultura.
              Categoria aceita o nome curto ("Herbicidas", "Óleos"). Linha que não puder entrar aparece marcada com o motivo e não é importada.
            </div>
            {!importProgPreview ? (
              <input type="file" accept=".xlsx,.xls,.csv" onChange={e=>{ const f=e.target.files[0]; if(f) lerPlanilhaProgramacao(f); e.target.value=""; }} style={{marginBottom:10}}/>
            ) : (()=> {
              const ok = importProgPreview.filter(l=>!linhaImportBloqueada(l));
              const nok = importProgPreview.filter(l=>linhaImportBloqueada(l));
              const aApagar = importProgSubstituir ? contarSubstituidos() : 0;
              return (<>
                <div style={{fontSize:12,color:"var(--t-fg-334155, #334155)",marginBottom:8}}>
                  <b>{importProgPreview.length}</b> linha(s) lida(s) · <b style={{color:"var(--t-fg-2e7d32, #2e7d32)"}}>{ok.length}</b> prontas pra importar
                  {nok.length>0 && <> · <b style={{color:"var(--t-fg-c62828, #c62828)"}}>{nok.length}</b> com pendência</>}
                </div>
                <label style={{display:"flex",alignItems:"flex-start",gap:8,padding:"8px 10px",background:importProgSubstituir?"var(--t-bg-fff3e0, #fff3e0)":"var(--t-bg-f7f7f7, #f7f7f7)",borderRadius:6,marginBottom:10,cursor:"pointer"}}>
                  <input type="checkbox" checked={importProgSubstituir} onChange={e=>setImportProgSubstituir(e.target.checked)} style={{marginTop:2}}/>
                  <span style={{fontSize:12,color:importProgSubstituir?"var(--t-fg-e65100, #e65100)":"var(--t-fg-555555, #555)"}}>
                    <b>Substituir</b> — apagar os produtos que já estão nas categorias desta planilha antes de importar,
                    deixando cada categoria igualzinha à planilha. Só mexe nas categorias e culturas que o arquivo traz.
                    {importProgSubstituir && aApagar>0 && <b> Serão apagados {aApagar} produto(s).</b>}
                  </span>
                </label>
                <div style={{overflowY:"auto",flex:1,marginBottom:12}}>
                  <table style={{width:"100%",borderCollapse:"collapse",fontSize:11}}>
                    <thead><tr style={{background:"var(--t-bg-ede7f6, #ede7f6)",position:"sticky",top:0}}>
                      {["","Cultura","Categoria","Produto","I.A.","Dose","Área","Preço","Situação"].map(h=>(
                        <th key={h} style={{padding:"6px 7px",textAlign:"left",color:"var(--t-fg-5e35b1, #5e35b1)",fontSize:9,letterSpacing:1,textTransform:"uppercase",whiteSpace:"nowrap"}}>{h}</th>
                      ))}
                    </tr></thead>
                    <tbody>
                      {importProgPreview.map((l,i)=>(
                        <tr key={i} style={{background:i%2===0?"var(--t-bg-ffffff, #fff)":"var(--t-bg-fafafa, #fafafa)",opacity:linhaImportBloqueada(l)?0.55:(l.marcado?1:0.5)}}>
                          <td style={{padding:"4px 7px"}}>
                            <input type="checkbox" checked={l.marcado&&!linhaImportBloqueada(l)} disabled={linhaImportBloqueada(l)}
                              onChange={()=>setImportProgPreview(pv=>pv.map((y,j)=>j===i?{...y,marcado:!y.marcado}:y))}/>
                          </td>
                          <td style={{padding:"4px 7px"}}>{l.cultura||"—"}</td>
                          <td style={{padding:"4px 7px"}}>{l.categoria||"—"}</td>
                          <td style={{padding:"4px 7px",fontWeight:600}}>{l.produto}</td>
                          <td style={{padding:"4px 7px",color:"var(--t-fg-888888, #888)"}}>{l.ingrediente_ativo||"—"}</td>
                          <td style={{padding:"4px 7px",textAlign:"right"}}>{l.dose?fmtN(l.dose,3):"—"}</td>
                          <td style={{padding:"4px 7px",textAlign:"right"}}>{l.area?fmtN(l.area,1):"—"}</td>
                          <td style={{padding:"4px 7px",textAlign:"right"}}>{l.preco?fmt(l.preco):"—"}</td>
                          <td style={{padding:"4px 7px",color:linhaImportBloqueada(l)?"var(--t-fg-c62828, #c62828)":"var(--t-fg-2e7d32, #2e7d32)"}}>
                            {linhaImportBloqueada(l) ? l.motivo : (l.motivo===MOTIVO_JA_EXISTE ? "substitui a existente" : "ok")}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </>);
            })()}
            {importProgErro && <div style={{fontSize:12,color:"var(--t-fg-c62828, #c62828)",marginBottom:10}}>{importProgErro}</div>}
            <div style={{display:"flex",justifyContent:"flex-end",gap:8}}>
              <button onClick={()=>{setShowImportProg(false);setImportProgPreview(null);setImportProgErro("");}}
                style={{padding:"8px 16px",background:"var(--t-bg-eeeeee, #eee)",border:"none",borderRadius:6,fontSize:12,cursor:"pointer"}}>Cancelar</button>
              {importProgPreview && (
                <button onClick={()=>{
                    const n = contarSubstituidos();
                    if (importProgSubstituir && n>0 && !window.confirm(`Isso vai APAGAR ${n} produto(s) das categorias desta planilha antes de importar. Confirma?`)) return;
                    aplicarImportProgramacao();
                  }}
                  style={{padding:"8px 16px",background:"#5e35b1",border:"none",borderRadius:6,color:"#fff",fontSize:12,fontWeight:700,cursor:"pointer"}}>
                  ✓ Importar {importProgPreview.filter(l=>l.marcado&&!linhaImportBloqueada(l)).length} produto(s)
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {/* ══════════════════════════════════════════════════════
          MODAL: CONFERIR OS INGREDIENTES ATIVOS ANTES DE GRAVAR
      ══════════════════════════════════════════════════════ */}
      {propostaIA && (
        <div style={{position:"fixed",inset:0,background:"rgba(0,0,0,0.45)",display:"flex",alignItems:"center",justifyContent:"center",zIndex:1000,padding:16}}>
          <div style={{background:"var(--t-bg-ffffff, #fff)",borderRadius:10,padding:20,maxWidth:820,width:"100%",maxHeight:"85vh",display:"flex",flexDirection:"column"}}>
            <div style={{fontWeight:700,fontSize:15,color:"var(--t-fg-00695c, #00695c)",marginBottom:6}}>🧪 Conferir antes de preencher</div>
            <div style={{fontSize:12,color:"var(--t-fg-666666, #666)",marginBottom:12}}>
              Desmarque o que estiver errado — só o que ficar marcado é gravado. A coluna <b>Fonte</b> mostra de onde veio cada ingrediente ativo.
              Produto cujo nome aparece no catálogo com ingredientes diferentes não entra nesta lista, pra não chutar.
            </div>
            <div style={{display:"flex",gap:8,marginBottom:8}}>
              <button onClick={()=>setPropostaIA(pv=>({...pv, propostas:pv.propostas.map(x=>({...x,marcado:true}))}))}
                style={{padding:"4px 10px",background:"var(--t-bg-e0f2f1, #e0f2f1)",border:"none",borderRadius:5,color:"var(--t-fg-00695c, #00695c)",fontSize:11,cursor:"pointer"}}>Marcar todos</button>
              <button onClick={()=>setPropostaIA(pv=>({...pv, propostas:pv.propostas.map(x=>({...x,marcado:false}))}))}
                style={{padding:"4px 10px",background:"var(--t-bg-f5f5f5, #f5f5f5)",border:"none",borderRadius:5,color:"var(--t-fg-666666, #666)",fontSize:11,cursor:"pointer"}}>Desmarcar todos</button>
            </div>
            <div style={{overflowY:"auto",flex:1,marginBottom:12}}>
              <table style={{width:"100%",borderCollapse:"collapse",fontSize:12}}>
                <thead><tr style={{background:"var(--t-bg-e0f2f1, #e0f2f1)",position:"sticky",top:0}}>
                  {["","Produto","Ingrediente ativo","Fonte","Cultura / Categoria"].map(h=>(
                    <th key={h} style={{padding:"6px 8px",textAlign:"left",color:"var(--t-fg-00695c, #00695c)",fontSize:9,letterSpacing:1,textTransform:"uppercase"}}>{h}</th>
                  ))}
                </tr></thead>
                <tbody>
                  {propostaIA.propostas.map((x,i)=>(
                    <tr key={i} style={{background:i%2===0?"var(--t-bg-ffffff, #fff)":"var(--t-bg-fafafa, #fafafa)",opacity:x.marcado?1:0.45}}>
                      <td style={{padding:"5px 8px"}}>
                        <input type="checkbox" checked={x.marcado}
                          onChange={()=>setPropostaIA(pv=>({...pv, propostas:pv.propostas.map((y,j)=>j===i?{...y,marcado:!y.marcado}:y)}))}/>
                      </td>
                      <td style={{padding:"5px 8px",fontWeight:600}}>{x.produto}</td>
                      <td style={{padding:"5px 8px",color:"var(--t-fg-333333, #333)"}}>{x.ia}</td>
                      <td style={{padding:"5px 8px",color:x.fonte.includes("marca")?"var(--t-fg-e65100, #e65100)":"var(--t-fg-888888, #888)",fontSize:11}}>{x.fonte}</td>
                      <td style={{padding:"5px 8px",color:"var(--t-fg-999999, #999)",fontSize:11}}>{x.cultura} / {x.categoria}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {propostaIA.semCorrespondencia.length>0 && (()=>{
                const comSugestao = propostaIA.semCorrespondencia.filter(e=>e.sugestoes.length>0);
                const semSugestao = propostaIA.semCorrespondencia.filter(e=>e.sugestoes.length===0);
                return (
                  <div style={{marginTop:14,borderTop:"1px solid var(--t-bd-eeeeee, #eee)",paddingTop:10}}>
                    <div style={{fontSize:11,fontWeight:700,color:"var(--t-fg-888888, #888)",textTransform:"uppercase",letterSpacing:0.5,marginBottom:6}}>
                      Sem correspondência segura ({propostaIA.semCorrespondencia.length})
                    </div>
                    {comSugestao.length>0 && (
                      <div style={{marginBottom:8}}>
                        <div style={{fontSize:11,color:"var(--t-fg-666666, #666)",marginBottom:6}}>Parecidos no catálogo — clique pra usar (some as {comSugestao.reduce((s,e)=>s+e.instancias.length,0)} ocorrência(s) pra revisão acima):</div>
                        {comSugestao.map(entry=>(
                          <div key={entry.key} style={{display:"flex",alignItems:"center",gap:8,flexWrap:"wrap",padding:"5px 0",borderBottom:"1px solid var(--t-bd-f5f5f5, #f5f5f5)"}}>
                            <span style={{fontSize:12,fontWeight:600,minWidth:150}}>{entry.produto}{entry.instancias.length>1?` (${entry.instancias.length}x)`:""}</span>
                            {entry.sugestoes.map((s,si)=>(
                              <button key={si} onClick={()=>escolherSugestaoIA(entry.key, s)}
                                title={s.ia}
                                style={{padding:"3px 9px",background:"var(--t-bg-ede7f6, #ede7f6)",border:"1px solid var(--t-bd-d1c4e9, #d1c4e9)",borderRadius:12,color:"var(--t-fg-4527a0, #4527a0)",fontSize:11,cursor:"pointer"}}>
                                {s.nome} <span style={{opacity:0.65}}>({Math.round(s.score*100)}%)</span>
                              </button>
                            ))}
                          </div>
                        ))}
                      </div>
                    )}
                    {semSugestao.length>0 && (
                      <div style={{fontSize:11,color:"var(--t-fg-888888, #888)"}}>
                        Nenhuma sugestão pra estes ({semSugestao.length}), ficam em branco: {semSugestao.slice(0,20).map(e=>e.produto).join(", ")}{semSugestao.length>20?"…":""}
                      </div>
                    )}
                  </div>
                );
              })()}
            </div>
            <div style={{display:"flex",justifyContent:"flex-end",gap:8}}>
              <button onClick={()=>setPropostaIA(null)}
                style={{padding:"8px 16px",background:"var(--t-bg-eeeeee, #eee)",border:"none",borderRadius:6,fontSize:12,cursor:"pointer"}}>Cancelar</button>
              <button onClick={aplicarPropostaIA}
                style={{padding:"8px 16px",background:"#00695c",border:"none",borderRadius:6,color:"#fff",fontSize:12,fontWeight:700,cursor:"pointer"}}>
                ✓ Preencher {propostaIA.propostas.filter(x=>x.marcado).length} produto(s)
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ══════════════════════════════════════════════════════
          MODAL: FECHAR COTAÇÃO
      ══════════════════════════════════════════════════════ */}
      {showFecharCotModal && (()=>{
        const allPrices = getCotData(cotContext);
        const produtos = getProdutos(cotContext);
        const fornecedores = getFornecedores(cotContext);
        const isAdubFechar = cotContext?.tipo==="adub";
        const isSemFechar = cotContext?.tipo==="sem";
        const isInsFechar = cotContext?.tipo==="ins";
        const tipoLabel = isAdubFechar ? "Adubação" : isSemFechar ? "Sementes" : "Insumos";
        const decisions = fecharDecisions || {};
        const setDecisions = setFecharDecisions;
        const vencLabels = getVencLabels(cotContext);
        const vencAtivos = getVencAtivos(cotContext);
        const vencsAtivos = ["v1","v2"].filter(vk=>vencAtivos[vk]);

        function updateSplit(key, idx, field, val) {
          setDecisions(d=>{ const nd={...d}; nd[key]={...nd[key],splits:nd[key].splits.map((s,i)=>i===idx?{...s,[field]:val}:s)}; return nd; });
        }
        function addSplit(key) {
          setDecisions(d=>{ const nd={...d}; nd[key]={...nd[key],splits:[...nd[key].splits,{nome:"",venc:"v1",qtd:0,preco:0}]}; return nd; });
        }
        function remSplit(key, idx) {
          setDecisions(d=>{ const nd={...d}; nd[key]={...nd[key],splits:nd[key].splits.filter((_,i)=>i!==idx)}; return nd; });
        }
        function calcPrecoMedio(splits) {
          const totalQtd = splits.reduce((s,x)=>s+(parseFloat(x.qtd)||0),0);
          if (!totalQtd) return 0;
          return splits.reduce((s,x)=>s+(parseFloat(x.preco)||0)*(parseFloat(x.qtd)||0)/totalQtd,0);
        }
        function confirmar() {
          const novasCompras = [];
          const pedidoPorFornecedor = {};
          const temporadaLabel = cotContext?.safra==="verao" ? "Verão" : "Inverno";
          const categoria = isAdubFechar ? "Adubação "+temporadaLabel : isSemFechar ? "Sementes "+temporadaLabel : "Químicos "+temporadaLabel;
          const unidadePadrao = isAdubFechar ? "TN" : isSemFechar ? "bag" : "L";
          Object.entries(decisions).forEach(([key,dec])=>{
            if (!dec.splits.some(s=>s.nome&&s.preco>0)) return;
            const pm = calcPrecoMedio(dec.splits);
            const forns = dec.splits.filter(s=>s.nome&&s.preco>0);
            const prod = produtos.find(p=>p.nome.toLowerCase()===key);
            fecharCotacao(key, forns, pm, dec.nomeReal, dec.iaReal, prod?.qtd_total||0);
            const unidade = prod?.unidade||unidadePadrao;
            const fornLabel = f => `${f.nome} (${vencLabels[f.venc||"v1"]})`;
            novasCompras.push({ id:newId(), data:new Date().toLocaleDateString("pt-BR"), safra:safraAtiva,
              categoria, produto:dec.nomeReal, unidade, quantidade:prod?.qtd_total||0,
              precoUnitario:pm, valorTotal:pm*(prod?.qtd_total||0), fornecedor:forns.map(fornLabel).join(" + "), obs:"" });
            // Pedido de compra: agrupa os itens vencidos por fornecedor, pra gerar a lista de envio.
            const totalPct = forns.reduce((s,f)=>s+(parseFloat(f.qtd)||0),0) || 100;
            forns.forEach(f=>{
              const qtd = (prod?.qtd_total||0) * ((parseFloat(f.qtd)||0)/totalPct);
              if (!pedidoPorFornecedor[f.nome]) {
                const fObj = fornecedores.find(x=>x.nome===f.nome);
                pedidoPorFornecedor[f.nome] = { telefone: fObj?.telefone||"", itens:[] };
              }
              pedidoPorFornecedor[f.nome].itens.push({ produto:dec.nomeReal, unidade, qtd, preco:f.preco, venc:vencLabels[f.venc||"v1"] });
            });
          });
          if (novasCompras.length) setComprasRecords(rs => [...rs, ...novasCompras]);
          if (Object.keys(pedidoPorFornecedor).length) {
            setPedidoCompra({ tipoLabel, safraLabel:temporadaLabel, fornecedores:pedidoPorFornecedor });
          }
          setShowFecharCotModal(false);
        }

        return (
          <div style={{position:"fixed",inset:0,background:"rgba(0,0,0,0.7)",display:"flex",alignItems:"center",justifyContent:"center",zIndex:1000,overflowY:"auto",padding:"20px"}}>
            <div style={{background:"#0d1e36",borderRadius:14,padding:"24px",width:"min(900px,95vw)",border:"1px solid #1e3a5f",maxHeight:"90vh",overflowY:"auto"}}>
              <div style={{color:"#e8f4fd",fontSize:18,fontWeight:800,marginBottom:4}}>✅ Fechar Cotação</div>
              <div style={{color:"var(--t-fg-5a7a9a, #5a7a9a)",fontSize:12,marginBottom:20}}>Selecione o fornecedor e preço final para cada produto. Para dividir entre fornecedores, adicione linhas. O preço médio ponderado será lançado na programação.</div>
              
              {produtos.map(p=>{
                const key=p.nome.toLowerCase();
                const dec=decisions[key];
                if (!dec) return null;
                const pm=calcPrecoMedio(dec.splits);
                const allVals=[];
                fornecedores.forEach(f=>{
                  const precos=allPrices[f.nome]||{};
                  vencsAtivos.forEach(vk=>{
                    const entry=precos[key]||{};
                    const preco=entry[vk];
                    if (preco>0) allVals.push({nome:f.nome, venc:vk, preco:Number(preco), nomeComercial:entry.nomeComercial||"", obs:entry.obs||""});
                  });
                });
                return (
                  <div key={key} style={{background:"#111d35",borderRadius:9,padding:"14px",marginBottom:10,border:"1px solid #1e3a5f"}}>
                    <div style={{display:"flex",gap:12,marginBottom:10,flexWrap:"wrap"}}>
                      <div style={{flex:2}}>
                        <div style={{fontSize:10,color:"var(--t-fg-5a7a9a, #5a7a9a)",marginBottom:3}}>NOME COMERCIAL</div>
                        <input value={dec.nomeReal} onChange={e=>setDecisions(d=>({...d,[key]:{...d[key],nomeReal:e.target.value}}))}
                          style={{width:"100%",padding:"6px 9px",background:"#0d1e36",border:"1px solid #1e3a5f",borderRadius:5,color:"#e8f4fd",fontSize:12,outline:"none",boxSizing:"border-box"}}/>
                      </div>
                      {isInsFechar && <div style={{flex:2}}>
                        <div style={{fontSize:10,color:"var(--t-fg-5a7a9a, #5a7a9a)",marginBottom:3}}>INGREDIENTE ATIVO</div>
                        <input value={dec.iaReal} onChange={e=>setDecisions(d=>({...d,[key]:{...d[key],iaReal:e.target.value}}))}
                          style={{width:"100%",padding:"6px 9px",background:"#0d1e36",border:"1px solid #1e3a5f",borderRadius:5,color:"#e8f4fd",fontSize:12,outline:"none",boxSizing:"border-box"}}/>
                      </div>}
                      <div style={{display:"flex",alignItems:"flex-end",gap:8}}>
                        <div style={{fontSize:11,color:"var(--t-fg-4ade80, #4ade80)",fontWeight:700}}>Preço médio: {fmtC(pm)}</div>
                      </div>
                    </div>
                    {allVals.length>0&&<div style={{display:"flex",gap:6,flexWrap:"wrap",marginBottom:8}}>
                      {allVals.map((v,vi)=>{
                      const tip=[v.nomeComercial?`Produto: ${v.nomeComercial}`:null,v.obs?`Obs: ${v.obs}`:null].filter(Boolean).join(" · ")||undefined;
                      return <span key={v.nome+v.venc+vi} title={tip} style={{fontSize:10,padding:"2px 8px",background:"#1e3a5f",borderRadius:10,color:"#7ab8ff",cursor:tip?"help":undefined}}>{v.nome}{v.nomeComercial?` (${v.nomeComercial})`:""} ({vencLabels[v.venc]}): {fmtC(v.preco)}</span>;
                    })}
                    </div>}
                    {dec.splits.map((split,si)=>(
                      <div key={si} style={{display:"flex",gap:8,alignItems:"center",marginBottom:6,flexWrap:"wrap"}}>
                        <select value={split.nome} onChange={e=>updateSplit(key,si,"nome",e.target.value)}
                          style={{flex:2,padding:"6px 9px",background:"#0d1e36",border:"1px solid #1e3a5f",borderRadius:5,color:"#e8f4fd",fontSize:12,outline:"none"}}>
                          <option value="">-- Fornecedor --</option>
                          {fornecedores.map(f=><option key={f.nome} value={f.nome}>{f.nome}</option>)}
                        </select>
                        <select value={split.venc||vencsAtivos[0]} onChange={e=>updateSplit(key,si,"venc",e.target.value)}
                          style={{flex:1,padding:"6px 9px",background:"#0d1e36",border:"1px solid #1e3a5f",borderRadius:5,color:"#e8f4fd",fontSize:12,outline:"none"}}>
                          {vencsAtivos.map(vk=><option key={vk} value={vk}>{vencLabels[vk]}</option>)}
                        </select>
                        <input type="number" placeholder="%" value={split.qtd} onChange={e=>updateSplit(key,si,"qtd",e.target.value)}
                          style={{width:70,padding:"6px 9px",background:"#0d1e36",border:"1px solid #1e3a5f",borderRadius:5,color:"#e8f4fd",fontSize:12,outline:"none",textAlign:"right"}}/>
                        <span style={{color:"var(--t-fg-5a7a9a, #5a7a9a)",fontSize:11}}>%</span>
                        <input type="number" placeholder="Preço" value={split.preco} onChange={e=>updateSplit(key,si,"preco",e.target.value)}
                          style={{width:110,padding:"6px 9px",background:"#0d1e36",border:"1px solid #1e3a5f",borderRadius:5,color:"#e8f4fd",fontSize:12,outline:"none",textAlign:"right"}}/>
                        {dec.splits.length>1&&<button onClick={()=>remSplit(key,si)} style={{background:"none",border:"none",color:"#e57373",cursor:"pointer",fontSize:14}}>✕</button>}
                      </div>
                    ))}
                    <button onClick={()=>addSplit(key)} style={{fontSize:11,color:"#4a9eff",background:"none",border:"1px dashed #1e3a5f",borderRadius:5,padding:"3px 10px",cursor:"pointer"}}>+ Dividir entre fornecedores</button>
                  </div>
                );
              })}

              <div style={{display:"flex",gap:12,marginTop:16}}>
                <button onClick={confirmar} style={{flex:1,padding:"13px",background:"linear-gradient(135deg,#2e7d32,var(--t-bg-1b5e20, #1b5e20))",border:"none",borderRadius:8,color:"#fff",fontSize:14,fontWeight:700,cursor:"pointer"}}>
                  ✅ Confirmar e Lançar na Programação
                </button>
                <button onClick={()=>setShowFecharCotModal(false)} style={{padding:"13px 20px",background:"#1e3a5f",border:"none",borderRadius:8,color:"#7a9ab8",fontSize:13,cursor:"pointer"}}>Cancelar</button>
              </div>
            </div>
          </div>
        );
      })()}

      {/* ══════════════════════════════════════════════════════
          MODAL: PEDIDO DE COMPRA (pós Fechar Cotação, agrupado por fornecedor)
      ══════════════════════════════════════════════════════ */}
      {pedidoCompra && (()=>{
        function textoFornecedor(nome, dados) {
          const linhas = dados.itens.map(it=>`• ${it.produto}: ${fmtN(it.qtd,1)} ${it.unidade} × ${fmt(it.preco)} = ${fmt(it.qtd*it.preco)} (${it.venc})`);
          const total = dados.itens.reduce((s,it)=>s+it.qtd*it.preco,0);
          return `🌿 GC Agro — Pedido de Compra\nCotação de ${pedidoCompra.tipoLabel} — ${pedidoCompra.safraLabel}\nFornecedor: ${nome}\n\n${linhas.join("\n")}\n\nTotal: ${fmt(total)}`;
        }
        function whatsappPedidoLink(nome, dados) {
          const msg = encodeURIComponent(textoFornecedor(nome, dados));
          return `https://wa.me/55${(dados.telefone||"").replace(/\D/g,"")}?text=${msg}`;
        }
        return (
          <div style={{position:"fixed",inset:0,background:"rgba(0,0,0,0.7)",display:"flex",alignItems:"center",justifyContent:"center",zIndex:1000,overflowY:"auto",padding:"20px"}}>
            <div style={{background:"var(--t-bg-ffffff, #fff)",borderRadius:14,padding:"24px",width:"min(800px,95vw)",maxHeight:"90vh",overflowY:"auto",boxShadow:"0 24px 80px rgba(0,0,0,0.3)"}}>
              <div style={{display:"flex",justifyContent:"space-between",alignItems:"flex-start",marginBottom:6}}>
                <div>
                  <div style={{fontSize:20,fontWeight:800,color:"var(--t-fg-1a3a1a, #1a3a1a)"}}>📋 Pedido de Compra</div>
                  <div style={{fontSize:12,color:"var(--t-fg-888888, #888)"}}>Cotação de {pedidoCompra.tipoLabel} — {pedidoCompra.safraLabel}. Cotação fechada e já lançada na Programação — envie a lista abaixo pra cada fornecedor.</div>
                </div>
                <button onClick={()=>setPedidoCompra(null)} style={{padding:"8px 14px",background:"var(--t-bg-f5f5f5, #f5f5f5)",border:"none",borderRadius:8,fontSize:13,cursor:"pointer"}}>Fechar ✕</button>
              </div>
              <div style={{display:"flex",flexDirection:"column",gap:14,marginTop:14}}>
                {Object.entries(pedidoCompra.fornecedores).map(([nome,dados])=>{
                  const total = dados.itens.reduce((s,it)=>s+it.qtd*it.preco,0);
                  return (
                    <div key={nome} style={{border:"1px solid var(--t-bd-e0e0e0, #e0e0e0)",borderRadius:10,padding:"14px 16px"}}>
                      <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:8,flexWrap:"wrap",gap:8}}>
                        <div style={{fontWeight:800,fontSize:15,color:"var(--t-fg-1a3a1a, #1a3a1a)"}}>{nome}</div>
                        <div style={{display:"flex",gap:8}}>
                          <button onClick={()=>navigator.clipboard.writeText(textoFornecedor(nome,dados))} style={{padding:"6px 12px",background:"var(--t-bg-f0f0f0, #f0f0f0)",border:"none",borderRadius:6,fontSize:11,cursor:"pointer"}}>📋 Copiar texto</button>
                          {dados.telefone && <a href={whatsappPedidoLink(nome,dados)} target="_blank" rel="noopener noreferrer" style={{padding:"6px 12px",background:"#25D366",color:"#fff",borderRadius:6,fontSize:11,textDecoration:"none",fontWeight:700}}>📱 WhatsApp</a>}
                        </div>
                      </div>
                      <div style={{overflowX:"auto"}}>
                        <table style={{width:"100%",borderCollapse:"collapse",fontSize:12}}>
                          <thead>
                            <tr style={{background:"var(--t-bg-f5f5f5, #f5f5f5)"}}>
                              {["Produto","Qtd.","Unid.","Preço","Total","Vencimento"].map(h=>(
                                <th key={h} style={{padding:"5px 8px",textAlign:"left",fontSize:10,color:"var(--t-fg-888888, #888)",textTransform:"uppercase",whiteSpace:"nowrap"}}>{h}</th>
                              ))}
                            </tr>
                          </thead>
                          <tbody>
                            {dados.itens.map((it,i)=>(
                              <tr key={i}>
                                <td style={{padding:"5px 8px",fontWeight:600}}>{it.produto}</td>
                                <td style={{padding:"5px 8px"}}>{fmtN(it.qtd,1)}</td>
                                <td style={{padding:"5px 8px"}}>{it.unidade}</td>
                                <td style={{padding:"5px 8px"}}>{fmt(it.preco)}</td>
                                <td style={{padding:"5px 8px",fontWeight:700,color:"var(--t-fg-2e7d32, #2e7d32)"}}>{fmt(it.qtd*it.preco)}</td>
                                <td style={{padding:"5px 8px",color:"var(--t-fg-888888, #888)"}}>{it.venc}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                      <div style={{textAlign:"right",marginTop:8,fontWeight:800,color:"var(--t-fg-2e7d32, #2e7d32)"}}>Total: {fmt(total)}</div>
                    </div>
                  );
                })}
              </div>
            </div>
          </div>
        );
      })()}

    </div>
    </div>

    {printAplicacaoId && (()=>{
      const ap = aplicacoesRecords.find(a=>a.id===printAplicacaoId);
      if (!ap) return null;
      const ciclo = ciclosRecords.find(c=>c.id===ap.cicloId);
      return (
        <div className="print-only" style={{padding:30,fontFamily:"system-ui,sans-serif",color:"var(--t-fg-111111, #111)"}}>
          <div style={{fontSize:20,fontWeight:800,marginBottom:4}}>Recomendação de Aplicação</div>
          <div style={{fontSize:12,color:"var(--t-fg-666666, #666)",marginBottom:16}}>GC Agro{ciclo?` · ${ciclo.nome}`:""}</div>
          <table style={{width:"100%",borderCollapse:"collapse",marginBottom:20,fontSize:13}}>
            <tbody>
              <tr><td style={{padding:"4px 0",fontWeight:700,width:160}}>Área(s):</td><td>{(ap.areaNomes||[]).join(", ")}</td></tr>
              <tr><td style={{padding:"4px 0",fontWeight:700}}>Área total:</td><td>{fmtN(ap.areaTotalHa,1)} ha</td></tr>
              <tr><td style={{padding:"4px 0",fontWeight:700}}>Data planejada:</td><td>{ap.dataPlanejada}</td></tr>
              {ap.dataRealizada && <tr><td style={{padding:"4px 0",fontWeight:700}}>Data realizada:</td><td>{ap.dataRealizada}</td></tr>}
              <tr><td style={{padding:"4px 0",fontWeight:700}}>Status:</td><td>{ap.status}</td></tr>
              {ap.areaPorTanqueHa>0 && (
                <tr><td style={{padding:"4px 0",fontWeight:700}}>Calda:</td><td>{fmtN(ap.vazao,0)} L/ha · tanque {fmtN(ap.capacidadeTanque,0)} L · {fmtN(ap.areaTotalHa/ap.areaPorTanqueHa,2)} tanques</td></tr>
              )}
            </tbody>
          </table>
          <table style={{width:"100%",borderCollapse:"collapse",fontSize:13}}>
            <thead>
              <tr style={{borderBottom:"2px solid #333"}}>
                {["Produto","Dose/ha",...(ap.areaPorTanqueHa>0?["Qtd./tanque"]:[]),"Qtd. total"].map(h=>(
                  <th key={h} style={{padding:"6px 4px",textAlign:h==="Produto"?"left":"right"}}>{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {(ap.itens||[]).map((it,idx)=>(
                <tr key={idx} style={{borderBottom:"1px solid var(--t-bd-dddddd, #ddd)"}}>
                  <td style={{padding:"6px 4px",fontWeight:600}}>{it.nome}</td>
                  <td style={{padding:"6px 4px",textAlign:"right"}}>{fmtN(it.dose,3)} {it.unidade}</td>
                  {ap.areaPorTanqueHa>0 && <td style={{padding:"6px 4px",textAlign:"right"}}>{it.qtdPorTanque!=null?`${fmtN(it.qtdPorTanque,3)} ${it.unidade}`:"—"}</td>}
                  <td style={{padding:"6px 4px",textAlign:"right",fontWeight:700}}>{fmtN(it.qtdTotal,1)} {it.unidade}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {ap.obs && <div style={{marginTop:16,fontSize:13}}><strong>Observação:</strong> {ap.obs}</div>}
          <div style={{marginTop:60,display:"flex",gap:60,fontSize:12}}>
            <div style={{flex:1,borderTop:"1px solid #333",paddingTop:6}}>Responsável técnico</div>
            <div style={{flex:1,borderTop:"1px solid #333",paddingTop:6}}>Aplicador</div>
          </div>
        </div>
      );
    })()}
    </>
  );
}

function StatC({label,value,color}){return <div style={{background:"#0d1e36",borderRadius:7,padding:"9px 11px"}}><div style={{fontSize:9,color:"var(--t-fg-5a7a9a, #5a7a9a)",textTransform:"uppercase",letterSpacing:1,marginBottom:3}}>{label}</div><div style={{fontSize:12,fontWeight:700,color}}>{value}</div></div>;}
// "fbDb existe" só confirma que o SDK do Firebase carregou — não que a conexão em tempo
// real está de pé (rede pode bloquear o WebSocket e o SDK carrega normalmente mesmo assim).
// ".info/connected" é o caminho especial do Firebase que reflete o estado real da conexão.
function useFirebaseConnected() {
  const [connected, setConnected] = useState(false);
  useEffect(() => {
    if (!fbDb) return;
    const ref = fbDb.ref(".info/connected");
    const cb = ref.on("value", snap => setConnected(snap.val()===true));
    return () => ref.off("value", cb);
  }, []);
  return connected;
}
function SyncBadge(){
  const connected = useFirebaseConnected();
  if (!fbDb) return <span title="Sem conexão com a nuvem — dados só neste aparelho/navegador" style={{fontSize:10,padding:"3px 9px",background:"#2a1a0d",border:"1px solid #f59e0b66",borderRadius:20,color:"var(--t-fg-f59e0b, #f59e0b)"}}>⚠ Somente local</span>;
  return connected
    ? <span title="Sincronizado em nuvem — outros aparelhos veem em tempo real" style={{fontSize:10,padding:"3px 9px",background:"#0d2a1a",border:"1px solid #2e7d3266",borderRadius:20,color:"var(--t-fg-4ade80, #4ade80)"}}>☁️ Sincronizado</span>
    : <span title="Sem conexão em tempo real com a nuvem agora — verifique sua internet. Dados ficam salvos neste aparelho e sincronizam quando a conexão voltar." style={{fontSize:10,padding:"3px 9px",background:"#2a1a0d",border:"1px solid #f59e0b66",borderRadius:20,color:"var(--t-fg-f59e0b, #f59e0b)"}}>🔄 Conectando...</span>;
}
function thS(align,bg,color="#7a9ab8"){return {padding:"8px 10px",background:bg,color,textAlign:align,fontSize:10,letterSpacing:1,fontWeight:600,textTransform:"uppercase",whiteSpace:"nowrap",border:"1px solid #1e3a5f22"};}
function tdS(align,bg,color="#c8dff0",bold=false){return {padding:"7px 10px",background:bg,color,textAlign:align,fontSize:11,fontWeight:bold?700:400,border:"1px solid #1e3a5f22",whiteSpace:"nowrap"};}

