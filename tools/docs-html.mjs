/**
 * Gera o HTML de um guia a partir do Markdown, para a página e o Markdown não divergirem.
 *
 * Uso:
 *   pnpm docs:html docs/deploy-intelicity.md
 *     grava docs/deploy-intelicity.html no visual de docs/api-pavimento.html: o <head> dele (CSS,
 *     fonte e logo embutidos) e a marca. Abre sem internet.
 *   pnpm docs:html docs/deploy-intelicity.md --artefato saida.html
 *     grava a página para publicar como Artifact no claude.ai: tema claro e escuro, sem logo, com
 *     botão de copiar nos blocos de comando. Sem <html>, <head> e <body>: a publicação os acrescenta.
 *
 * Imagem sozinha num parágrafo vira <figure>. SVG entra inline (herda a fonte da página); PNG e JPG
 * entram como data URI. O primeiro `# ` é o título, o texto até o primeiro `## ` é o subtítulo, e
 * cada `## ` vira uma seção, numerada como "Passo N" quando o título começa com `N. `.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, extname, join } from 'node:path';
import process from 'node:process';
import { micromark } from 'micromark';
import { gfm, gfmHtml } from 'micromark-extension-gfm';

const MODELO = 'docs/api-pavimento.html';
const SVG_CLASSES = [
  'titulo',
  'sub',
  'coluna',
  'nome-claro',
  'desc-claro',
  'nome',
  'desc',
  'rotulo',
  'caixa',
  'interna',
  'linha',
];

const args = process.argv.slice(2);
const mdPath = args[0];
const artefatoIndex = args.indexOf('--artefato');
const artefatoPath = artefatoIndex >= 0 ? args[artefatoIndex + 1] : undefined;
if (!mdPath || !mdPath.endsWith('.md') || (artefatoIndex >= 0 && !artefatoPath)) {
  console.error('Uso: pnpm docs:html <arquivo.md> [--artefato <saida.html>]');
  process.exit(1);
}

const md = readFileSync(mdPath, 'utf8');
const escapeHtml = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** No artefato, classes e ids do SVG levam prefixo para não colidir com os da página. */
function svgInline(file, prefixar) {
  let svg = readFileSync(file, 'utf8').replace(/<\?xml[^>]*>\s*/, '');
  if (prefixar) {
    for (const c of SVG_CLASSES) {
      svg = svg
        .replace(new RegExp(`\\.${c}(?![\\w-])`, 'g'), `.dg-${c}`)
        .replace(new RegExp(`class="${c}"`, 'g'), `class="dg-${c}"`);
    }
    svg = svg
      .replace(/ id="([\w-]+)"/g, ' id="dg-$1"')
      .replace(/url\(#([\w-]+)\)/g, 'url(#dg-$1)')
      .replace(
        /aria-labelledby="([^"]+)"/,
        (_, ids) => `aria-labelledby="${ids.replace(/(\S+)/g, 'dg-$1')}"`,
      );
  }
  return svg.replace(/<svg /, '<svg class="diagram" ');
}

function renderer(prefixarSvg, extras) {
  const embed = (html) =>
    html.replace(/<p><img src="([^"]+)" alt="([^"]*)" \/><\/p>/g, (_, src, alt) => {
      const file = join(dirname(mdPath), src);
      if (extname(file) === '.svg')
        return `<figure tabindex="0">${svgInline(file, prefixarSvg)}</figure>`;
      const mime = extname(file) === '.png' ? 'image/png' : 'image/jpeg';
      const data = readFileSync(file).toString('base64');
      return `<figure tabindex="0"><img src="data:${mime};base64,${data}" alt="${alt}"></figure>`;
    });
  const render = (text) =>
    extras(
      embed(micromark(text, { extensions: [gfm()], htmlExtensions: [gfmHtml()] }))
        .replace(
          /<table>/g,
          '<div class="table-wrap" tabindex="0" role="region" aria-label="Tabela"><table>',
        )
        .replace(/<\/table>/g, '</table></div>'),
    );
  const inline = (s) => render(s).replace(/^<p>|<\/p>\s*$/g, '');
  return { render, inline };
}

/** Título, subtítulo e seções pelos `## `, ignorando os que estão dentro de cerca de código. */
function estrutura() {
  const lines = md.split('\n');
  const title = lines[0].replace(/^# /, '').trim();
  const firstH2 = lines.findIndex((line) => line.startsWith('## '));
  const lead = lines.slice(1, firstH2).join('\n').trim();
  const sections = [];
  let current = null;
  let inFence = false;
  for (const line of lines.slice(firstH2)) {
    if (/^\s*```/.test(line)) inFence = !inFence;
    if (!inFence && line.startsWith('## ')) {
      const raw = line.slice(3).trim();
      const match = /^(\d+)\.\s+(.*)$/.exec(raw);
      current = { number: match?.[1] ?? null, heading: match ? match[2] : raw, body: [] };
      sections.push(current);
      continue;
    }
    current.body.push(line);
  }
  const used = new Set();
  for (const section of sections) {
    let id =
      section.heading
        .normalize('NFD')
        .replace(/[̀-ͯ]/g, '')
        .toLowerCase()
        .replace(/`/g, '')
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '')
        .slice(0, 40) || 'secao';
    while (used.has(id)) id += '-2';
    used.add(id);
    section.id = id;
  }
  return { title, lead, sections };
}

const rotulo = (section) => (section.number ? `Passo ${section.number}` : 'Contexto');
const { title, lead, sections } = estrutura();

function paginaDoRepositorio() {
  const { render, inline } = renderer(false, (html) =>
    html
      .replace(/<ul>/g, '<ul class="requirements">')
      .replace(/<ol( start=|>)/g, '<ol class="requirements"$1'),
  );
  const model = readFileSync(MODELO, 'utf8');
  let head = model.slice(model.indexOf('<head>'), model.indexOf('</head>') + '</head>'.length);
  head = head
    .replace(/<title>[^<]*<\/title>/, `<title>${escapeHtml(title)} | Intelicity</title>`)
    .replace(
      /<meta name="claude:search" content="[^"]*">/,
      `<meta name="claude:search" content="${escapeHtml(title)}">`,
    )
    // Lista em grid cresce até a largura de um <pre> longo e estica a página: o bloco rola por dentro.
    .replace(
      '</head>',
      '<style>figure svg.diagram{display:block;width:100%;height:auto;border:1px solid var(--line)}' +
        '.requirements{grid-template-columns:minmax(0,1fr)}.requirements>li{min-width:0}.requirements pre{max-width:100%}</style>\n</head>',
    );
  const brandStart = model.indexOf('<div class="brand">');
  const brand = model
    .slice(brandStart, model.indexOf('</div>', brandStart) + '</div>'.length)
    .replace(/<span>[^<]*<\/span>/, '<span>Backend · Guia de publicação</span>');
  const nav = sections
    .map((s) => `<a href="#${s.id}">${s.number ? `${s.number}. ` : ''}${inline(s.heading)}</a>`)
    .join('');
  const body = sections
    .map(
      (s) =>
        `<section id="${s.id}" aria-labelledby="${s.id}-t"><p class="section-label">${rotulo(s)}</p>` +
        `<h2 id="${s.id}-t">${inline(s.heading)}</h2>\n${render(s.body.join('\n'))}</section>`,
    )
    .join('\n');
  return `<!DOCTYPE html>
<html lang="pt-BR">
${head}
<body>
<main class="page">
<header>${brand}
<p class="eyebrow">Curitiba · Qualidade do pavimento</p><h1>${escapeHtml(title)}</h1>
<p class="lead">${inline(lead)}</p>
<p class="meta"><span><strong>API:</strong> <code>curitiba-ilum-api</code>, <code>main</code></span><span><strong>Fonte:</strong> <code>${escapeHtml(mdPath)}</code></span></p>
<nav class="navigation" aria-label="Conteúdo">${nav}</nav></header>
${body}
<p class="note"><strong>Fonte.</strong> Esta página é gerada de <code>${escapeHtml(mdPath)}</code> por <code>pnpm docs:html</code>. Mudou o Markdown, gere de novo.</p>
<footer><span>Intelicity · Backend</span><span>${escapeHtml(title)}</span></footer>
</main>
</body>
</html>
`;
}

function paginaDoArtefato() {
  const { render, inline } = renderer(true, (html) =>
    html
      .replace(
        /<pre>/g,
        '<div class="codigo"><button type="button" class="copiar">Copiar</button><pre>',
      )
      .replace(/<\/pre>/g, '</pre></div>'),
  );
  const toc = sections
    .map(
      (s) =>
        `<li><a href="#${s.id}"><span class="num">${s.number ?? '·'}</span>${inline(s.heading)}</a></li>`,
    )
    .join('');
  const body = sections
    .map(
      (s) =>
        `<section id="${s.id}" aria-labelledby="${s.id}-t"><p class="rotulo">${rotulo(s)}</p>` +
        `<h2 id="${s.id}-t">${inline(s.heading)}</h2>\n${render(s.body.join('\n'))}</section>`,
    )
    .join('\n');
  return `<title>Publicação da API de pavimento</title>
<meta name="claude:viewport-fit-sides" content="cover">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter:wght@400;600&family=JetBrains+Mono:wght@400;600&family=Montserrat:wght@600;700&display=swap">
<style>${CSS_ARTEFATO}</style>
<div class="pagina">
<header>
<p class="olho">Curitiba · Qualidade do pavimento</p>
<h1>${escapeHtml(title)}</h1>
<p class="lead">${inline(lead)}</p>
<p class="meta"><span><b>Repositório:</b> <code>inteli-city/curitiba-ilum-api</code></span><span><b>Branch:</b> <code>main</code></span><span><b>Fonte:</b> <code>${escapeHtml(mdPath)}</code></span></p>
</header>
<nav aria-label="Conteúdo"><ol>${toc}</ol></nav>
<main>
${body}
</main>
<footer>Gerado de <code>${escapeHtml(mdPath)}</code>, na <code>main</code> da API. Em caso de diferença, vale o Markdown.</footer>
</div>
<script>${SCRIPT_ARTEFATO}</script>
`;
}

const CSS_ARTEFATO = `
/* Documento técnico de operação: coluna de leitura larga, índice no topo, tabelas e comandos com rolagem própria. */
:root{
  --bg:#FAF8FB;--surface:#FFFFFF;--fg:#1D1A1F;--muted:#5F5763;--line:#E4DAE7;
  --accent:#5A1B62;--accent-2:#8A5A91;--code-bg:#F3EDF5;--code-fg:#2A2230;--ok:#1F6B45;
  --f-display:"Montserrat",system-ui,sans-serif;--f-body:"Inter",system-ui,sans-serif;--f-mono:"JetBrains Mono",ui-monospace,Consolas,monospace;
}
@media (prefers-color-scheme: dark){:root:not([data-theme="light"]){
  --bg:#141116;--surface:#1C181F;--fg:#ECE6EF;--muted:#B2A8B6;--line:#342C38;
  --accent:#D7A8DE;--accent-2:#B48ABB;--code-bg:#221C26;--code-fg:#E6DDEA;--ok:#7CC9A0;color-scheme:dark}}
:root[data-theme="dark"]{
  --bg:#141116;--surface:#1C181F;--fg:#ECE6EF;--muted:#B2A8B6;--line:#342C38;
  --accent:#D7A8DE;--accent-2:#B48ABB;--code-bg:#221C26;--code-fg:#E6DDEA;--ok:#7CC9A0;color-scheme:dark}
*{box-sizing:border-box}
html{scroll-behavior:smooth;scroll-padding-top:16px}
@media (prefers-reduced-motion: reduce){html{scroll-behavior:auto}}
body{background:var(--bg);color:var(--fg);font:15px/1.65 var(--f-body);margin:0}
.pagina{max-width:1040px;margin:0 auto;padding-block:40px 56px;padding-left:max(16px, env(safe-area-inset-left, 0px));padding-right:max(16px, env(safe-area-inset-right, 0px))}
header{display:grid;gap:14px;padding-bottom:28px;border-bottom:1px solid var(--line)}
.olho{font:600 12px/1.4 var(--f-display);letter-spacing:.09em;text-transform:uppercase;color:var(--accent-2);margin:0}
h1{font:700 clamp(28px,4.6vw,40px)/1.15 var(--f-display);letter-spacing:-.02em;margin:0;text-wrap:balance}
.lead{font-size:17px;color:var(--muted);margin:0;max-width:65ch}
.meta{display:flex;flex-wrap:wrap;gap:6px 22px;margin:0;font-size:13px;color:var(--muted)}
.meta b{color:var(--fg);font-weight:600}
nav{margin:24px 0 8px}
nav ol{list-style:none;margin:0;padding:0;display:grid;grid-template-columns:repeat(auto-fill,minmax(230px,1fr));gap:4px 18px}
nav a{display:flex;gap:10px;align-items:baseline;padding:5px 0;color:var(--fg);text-decoration:none;font-size:14px}
nav a:hover{color:var(--accent)}
nav .num{font:600 12px var(--f-mono);color:var(--accent-2);min-width:1.6em;font-variant-numeric:tabular-nums}
section{padding-top:34px;margin-top:34px;border-top:1px solid var(--line);min-width:0}
.rotulo{font:600 11px/1.4 var(--f-display);letter-spacing:.09em;text-transform:uppercase;color:var(--accent-2);margin:0 0 6px}
h2{font:700 24px/1.3 var(--f-display);letter-spacing:-.015em;margin:0 0 14px;text-wrap:balance}
h3{font:600 17px/1.35 var(--f-display);color:var(--accent);margin:28px 0 10px}
p,li{max-width:72ch}
p{margin:0 0 12px}
a{color:var(--accent);text-underline-offset:3px}
a:focus-visible,button:focus-visible,.table-wrap:focus-visible,figure:focus-visible{outline:3px solid var(--accent-2);outline-offset:3px}
ul,ol{margin:0 0 14px;padding-left:22px;display:grid;grid-template-columns:minmax(0,1fr);gap:6px}
li{min-width:0}
li>ul,li>ol{margin:6px 0 0}
li::marker{color:var(--accent-2)}
strong{font-weight:600}
code{font:13px/1.5 var(--f-mono);background:var(--code-bg);color:var(--code-fg);padding:1px 5px;border-radius:4px;overflow-wrap:anywhere}
.codigo{position:relative;margin:10px 0 16px;min-width:0;max-width:100%}
pre{margin:0;overflow-x:auto;padding:14px 16px;background:var(--code-bg);border:1px solid var(--line);border-radius:8px}
pre code{background:none;padding:0;font-size:12.5px;line-height:1.6;overflow-wrap:normal;white-space:pre}
.copiar{position:absolute;top:8px;right:8px;font:600 11px var(--f-body);padding:4px 9px;border:1px solid var(--line);border-radius:6px;background:var(--surface);color:var(--muted);cursor:pointer}
.copiar:hover{color:var(--accent);border-color:var(--accent-2)}
.copiar.feito{color:var(--ok)}
.table-wrap{overflow-x:auto;border:1px solid var(--line);border-radius:8px;margin:6px 0 18px;background:var(--surface)}
table{border-collapse:collapse;width:100%;font-size:13.5px}
th{text-align:left;font:600 12px/1.4 var(--f-display);color:var(--accent);background:var(--code-bg);letter-spacing:.02em}
th,td{padding:10px 14px;border-bottom:1px solid var(--line);vertical-align:top}
td{min-width:120px}
tbody tr:last-child td{border-bottom:0}
figure{margin:6px 0 20px;overflow-x:auto;border:1px solid var(--line);border-radius:10px}
figure svg{display:block;width:100%;min-width:720px;height:auto}
figure img{max-width:100%;height:auto;display:block}
footer{margin-top:40px;padding-top:16px;border-top:1px solid var(--line);font-size:12px;color:var(--muted)}
`;

const SCRIPT_ARTEFATO = `
document.querySelectorAll(".copiar").forEach((botao) => {
  botao.addEventListener("click", () => {
    const pre = botao.nextElementSibling;
    const texto = pre.innerText.replace(/\\n$/, "");
    const marcar = () => { botao.textContent = "Copiado"; botao.classList.add("feito"); setTimeout(() => { botao.textContent = "Copiar"; botao.classList.remove("feito"); }, 1600); };
    const selecionar = () => { const r = document.createRange(); r.selectNodeContents(pre); const s = getSelection(); s.removeAllRanges(); s.addRange(r); botao.textContent = "Selecionado"; };
    try { navigator.clipboard.writeText(texto).then(marcar, selecionar); } catch { selecionar(); }
  });
});
`;

if (artefatoPath) {
  writeFileSync(artefatoPath, paginaDoArtefato());
  console.log(`ok: ${artefatoPath} (${sections.length} seções)`);
} else {
  const out = mdPath.replace(/\.md$/, '.html');
  writeFileSync(out, paginaDoRepositorio());
  console.log(`ok: ${out} (${sections.length} seções)`);
}
