(() => {
  const { el } = G;
  const cfg = window.GARTEN_CONFIG;
  const app = document.getElementById("app");
  document.getElementById("brand").replaceChildren(el("img", { src: "assets/logo.svg", alt: "garten" }));
  document.getElementById("top-actions").append(GartenTheme.button());

  const params = new URLSearchParams(location.search);
  const slug = params.get("m");
  const token = new URLSearchParams(location.hash.slice(1)).get("k");
  // Link de um post (?p=id): a página mostra só ele. Se o post não existir mais, cai no mês inteiro.
  const target = /^[0-9a-f-]{36}$/.test(params.get("p") || "") ? params.get("p") : null;
  let solo = null;
  const showNav = () => document.getElementById("top-actions").prepend(
    el("nav", { class: "topnav" },
      G.navLink(monthHref(), "Pauta do mês", "pauta", true),
      G.navLink(`radar-cliente.html?m=${encodeURIComponent(slug)}#k=${encodeURIComponent(token)}`, "Radar", "radar", false),
      G.navLink(`relatorio-cliente.html?m=${encodeURIComponent(slug)}#k=${encodeURIComponent(token)}`, "Relatório", "publicacoes", false)));
  const monthHref = () => `index.html?m=${encodeURIComponent(slug)}#k=${encodeURIComponent(token)}`;
  if (slug && token && !target) showNav();
  const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
  // Sessão de admin no mesmo navegador (Rapha logado no painel): libera controles só dele.
  // O cliente nunca carrega o Supabase; a permissão real é checada no banco.
  let adminSb = null;
  async function detectAdmin() {
    let has = false;
    try { has = Object.keys(localStorage).some((k) => /^sb-.+-auth-token$/.test(k)); } catch { /* ok */ }
    if (!has) return;
    await new Promise((ok, bad) => document.head.append(Object.assign(document.createElement("script"), { src: "vendor/supabase.js", onload: ok, onerror: bad })));
    const sb = window.supabase.createClient(cfg.supabaseUrl, cfg.publishableKey);
    const { data } = await sb.rpc("my_role");
    if (data !== "admin") return;
    adminSb = sb;
    data_posts_refresh();
  }
  function data_posts_refresh() { for (const p of data?.posts || []) refresh(p.id); }
  const openTab = {};
  const openCards = {}; // abre/fecha manual de cada card (sobrevive ao re-render)
  let data = null;
  let pillarFocus = null; // pilar escolhido pelo usuário (filtra o calendário)
  let cycleTimer = null;

  const store = {
    get(k) { try { return localStorage.getItem(k); } catch { return null; } },
    set(k, v) { try { localStorage.setItem(k, v); } catch { /* sem storage */ } },
  };

  async function api(method, body, view) {
    const res = await fetch(`${cfg.functionUrl}?m=${encodeURIComponent(slug)}${view ? `&v=${view}` : ""}`, {
      method,
      headers: { "x-month-token": token, ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(json.error || "Erro de conexão");
    if (json.posts) json.posts = G.nest(json.posts); // o Stories do card fica dentro do feed (post.story)
    return json;
  }

  const gate = (title, text) => app.replaceChildren(el("div", { class: "gate wrap" }, el("h1", {}, title), el("p", {}, text)));
  const norm = (s) => (s || "").trim().toLowerCase();

  // ---------- Editorias ----------
  // Linhas editoriais fixas (banco). Cada mês define o mix ideal em overview.mix.
  function pillars() {
    const mix = (data.month.overview || {}).mix || {};
    const planned = data.posts.filter((p) => p.kind !== "oportunidade");
    return (data.editorias || [])
      .filter((e) => !e.seasonal || +mix[e.slug] > 0 || data.posts.some((p) => p.editoria === e.slug))
      .slice(0, 9).map((e) => ({
        slug: e.slug, nome: e.name, desc: e.description || "", shape: e.shape,
        count: planned.filter((p) => p.editoria === e.slug).length,
        ideal: mix[e.slug] != null && Number.isFinite(+mix[e.slug]) ? +mix[e.slug] : null,
      }));
  }
  const isOpp = (p) => p.kind === "oportunidade";
  const plannedTotal = () => data.posts.filter((p) => !isOpp(p)).length;

  // Prazo de resposta das oportunidades
  function deadlineText(iso) {
    const t = new Date(iso), now = Date.now(), diff = t - now;
    const when = t.toLocaleString("pt-BR", { weekday: "short", hour: "2-digit", minute: "2-digit" });
    if (diff <= 0) return { text: `Prazo vencido (${when})`, level: "over" };
    const h = Math.floor(diff / 3600e3), m = Math.floor((diff % 3600e3) / 60e3);
    const left = h >= 24 ? `${Math.floor(h / 24)}d ${h % 24}h` : h ? `${h}h ${m}min` : `${m}min`;
    return { text: `Responder até ${when} · faltam ${left}`, level: diff < 2 * 3600e3 ? "soon" : "ok" };
  }
  function deadlineChip(post) {
    if (!isOpp(post) || !post.respond_by || post.scheduled) return null;
    if (G.postSummary(data, post) === "aprovado") return null;
    const n = el("span", { class: "chip deadline", "data-deadline": post.respond_by });
    const d = deadlineText(post.respond_by); n.textContent = d.text; n.dataset.level = d.level;
    return n;
  }
  setInterval(() => document.querySelectorAll("[data-deadline]").forEach((n) => {
    const d = deadlineText(n.dataset.deadline); n.textContent = d.text; n.dataset.level = d.level;
  }), 30000);
  const oppBadge = (p) => isOpp(p) ? el("span", { class: "chip opp" }, p.origin === "cliente" ? "Oportunidade · pedido de vocês" : p.origin === "radar" ? "Oportunidade · validada por vocês no radar" : "Oportunidade") : null;
  const edName = (slug) => ((data.editorias || []).find((e) => e.slug === slug) || {}).name || "";
  // Rótulos na voz de quem aprova: deixa claro de quem é a vez
  const LABEL = { aprovado: "Aprovado", reprovado: "Ajuste pedido", contestado: "Em discussão", pendente: "Sua vez", aguardando: "Garten produzindo" };
  const STAGE_NAME = { pauta: "pauta", arte: "post" };

  // O que espera resposta deles: a etapa mais avançada do post sem decisão
  function waiting() {
    const out = [];
    for (const p of data.posts) {
      // Feed resolvido, mas o Stories do card ainda espera resposta
      if (p.story && !G.isLocked(p.story) && ["pendente", "contestado"].includes(G.stageState(data, p.story, "arte").status)) { out.push({ post: p, stage: "arte" }); continue; }
      if (p.scheduled) continue;
      const stage = ["arte", "pauta"].find((k) => G.stageState(data, p, k).status !== "aguardando");
      if (!stage) continue;
      const stt = G.stageState(data, p, stage);
      if (stt.status === "pendente" || stt.status === "contestado") out.push({ post: p, stage });
    }
    return out;
  }

  function counts() {
    const c = { aprovado: 0, ajuste: 0, pendente: 0 };
    for (const p of data.posts) {
      const s = G.postSummary(data, p);
      if (s === "aprovado") c.aprovado++;
      else if (s === "reprovado" || s === "contestado") c.ajuste++;
      else c.pendente++;
    }
    return c;
  }

  // ---------- Sua vez: o primeiro que eles veem ----------
  function todo() {
    const list = waiting();
    if (!list.length) {
      return el("div", { class: "todo done", id: "todo" },
        el("b", {}, "Tudo respondido"),
        el("span", {}, "Quando a Garten subir algo novo, aparece aqui."));
    }
    return el("div", { class: "todo", id: "todo" },
      el("b", {}, `${list.length} ${list.length === 1 ? "item espera" : "itens esperam"} a resposta de vocês`),
      el("ul", {}, list.slice(0, 6).map(({ post, stage }) => el("li", {},
        el("button", { type: "button", onclick: () => { openTab[post.id] = stage; refresh(post.id); goTo(post.id); } },
          el("span", { class: "todo-day" }, `${G.fmtDate(post.post_date).getDate()}/${String(G.fmtDate(post.post_date).getMonth() + 1).padStart(2, "0")}`),
          el("span", { class: "todo-title" }, post.title),
          el("span", { class: "todo-stage" }, isOpp(post) ? "post pronto" : STAGE_NAME[stage]))))),
      list.length > 6 ? el("span", {}, `e mais ${list.length - 6} abaixo`) : null);
  }

  // ---------- Hero ----------
  function hero() {
    const ov = data.month.overview || {};
    const pils = pillars();
    const total = data.posts.length;
    const dates = data.posts.map((p) => G.fmtDate(p.post_date));
    const range = dates.length ? `de ${dates[0].getDate()} a ${dates[dates.length - 1].getDate()}` : "";

    const left = el("div", {},
      el("div", { class: "eyebrow neon" }, "Garten · Instagram"),
      el("h1", {}, el("span", { class: "ln off" }, "Pauta de"), el("span", { class: "ln hl" }, data.month.title)),
      el("p", { class: "sub" }, `${total} ${total === 1 ? "conteúdo" : "conteúdos"}${range ? ", " + range : ""}`),
      ov.intro ? el("p", { class: "intro" }, ov.intro) : null,
      todo());

    if (!pils.length) return el("section", { class: "hero" }, GartenIso.outline("hero-mark"), el("div", { class: "wrap" }, left));

    const { svg, groups } = GartenIso.build(pils, pils.map((p) => p.count));
    const headName = el("b", {});
    const headCount = el("span", {});
    const chips = pils.map((p, i) => el("button", {
      class: "pil", type: "button", "aria-pressed": "false",
      onclick: () => { stopCycle(); pillarFocus = pillarFocus === i ? null : i; select(i, true); },
      onmouseenter: () => { if (pillarFocus == null) { stopCycle(); select(i); } },
    }, el("b", {}, p.nome), el("span", {}, `${p.count} ${p.count === 1 ? "post" : "posts"}`)));

    function select(i, user) {
      const p = pils[i];
      const pt = plannedTotal();
      const pct = pt ? Math.round((p.count / pt) * 100) : 0;
      headName.textContent = `${p.nome} · ${pct}% do mês`;
      headCount.textContent = p.desc;
      groups.forEach((g, j) => g?.classList.toggle("on", j === i));
      chips.forEach((c, j) => c.setAttribute("aria-pressed", String(user ? pillarFocus === j : j === i)));
      if (user) applyCalendarFilter();
    }
    groups.forEach((g, i) => g?.addEventListener("click", () => chips[i].click()));

    let cur = pils.reduce((best, p, i) => (p.count > pils[best].count ? i : best), 0);
    select(cur);
    stopCycle();
    if (!reduce && pils.length > 1) cycleTimer = setInterval(() => { cur = (cur + 1) % pils.length; select(cur); }, 3200);

    return el("section", { class: "hero" }, GartenIso.outline("hero-mark"), el("div", { class: "wrap hero-grid" },
      left,
      el("div", { class: "iso-wrap" },
        el("div", { class: "eyebrow hero-eyebrow" }, "O mês por editoria · toque para filtrar o calendário"),
        svg, el("div", { class: "pil-head" }, headName, headCount), el("div", { class: "pils" }, chips))));
  }
  function stopCycle() { if (cycleTimer) { clearInterval(cycleTimer); cycleTimer = null; } }

  function applyCalendarFilter() {
    const p = pillarFocus == null ? null : pillars()[pillarFocus];
    document.querySelectorAll("[data-ed]").forEach((n) => {
      n.style.opacity = !p || n.dataset.ed === p.slug ? "" : ".3";
    });
  }

  // ---------- Mix do mês: ideal x planejado ----------
  function mixChart() {
    const pils = pillars();
    const total = plannedTotal();
    const opps = data.posts.filter(isOpp).length;
    if (!pils.length || !total) return null;
    const ov = data.month.overview || {};
    const hasIdeal = pils.some((p) => p.ideal != null);
    // Escala até a próxima dezena acima do maior valor (planejado ou ideal): barras usam a trilha toda
    const pctOf = (p) => Math.round((p.count / total) * 100);
    const top = Math.min(100, Math.max(10, Math.ceil(Math.max(...pils.map((p) => Math.max(pctOf(p), p.ideal || 0))) / 10) * 10));
    const at = (v) => `${(Math.min(v, top) / top) * 100}%`;
    const rows = pils.map((p) => {
      const pct = pctOf(p);
      const gap = p.ideal == null ? 0 : pct - p.ideal;
      const flag = p.ideal == null || Math.abs(gap) < 10 ? null : gap > 0 ? "acima do ideal" : "abaixo do ideal";
      const fill = el("div", { class: "mix-fill" });
      // Acima do ideal: o trecho que passa do ideal fica mais claro
      if (p.ideal != null && pct > p.ideal) fill.style.setProperty("--cut", `${(p.ideal / pct) * 100}%`);
      requestAnimationFrame(() => setTimeout(() => { fill.style.width = at(pct); }, 120));
      // Ideal = faixa fantasma por baixo da barra
      const ghost = p.ideal != null ? el("div", { class: "mix-ideal", title: `Ideal ${p.ideal}%` }) : null;
      if (ghost) ghost.style.width = at(p.ideal);
      return el("div", { class: "mix-row", "data-ed": p.slug },
        el("div", { class: "mix-name" }, el("b", {}, p.nome), el("span", {}, `${p.count} ${p.count === 1 ? "post" : "posts"}`)),
        el("div", { class: "mix-track", role: "img", "aria-label": `${p.nome}: ${pct}% planejado${p.ideal != null ? `, ideal ${p.ideal}%` : ""}` }, ghost, fill),
        el("div", { class: "mix-val" }, el("b", {}, `${pct}%`),
          p.ideal != null ? el("span", {}, `ideal ${p.ideal}%`) : null,
          flag ? el("em", { class: gap > 0 ? "up" : "down" }, flag) : null));
    });
    // Régua única no rodapé, de 10 em 10
    const ticks = Array.from({ length: top / 10 + 1 }, (_, i) => i * 10);
    const axis = el("div", { class: "mix-row mix-axis", "aria-hidden": "true" }, el("span"),
      el("div", { class: "mix-scale" }, ticks.map((t) => { const s = el("span", {}, `${t}%`); s.style.left = at(t); return s; })), el("span"));
    const mixBox = el("div", { class: "mix" });
    mixBox.style.setProperty("--grid", `${100 / (top / 10)}%`);
    return el("section", { class: "block wrap reveal", id: "mix" },
      el("div", { class: "sec-head" },
        el("div", {}, el("div", { class: "eyebrow" }, "O mix do mês"),
          el("h2", {}, hasIdeal ? "Ideal × planejado" : "Posts por editoria")),
        hasIdeal ? el("div", { class: "legend" },
          el("span", {}, el("i", { class: "mix-key-fill" }), "Planejado"),
          el("span", {}, el("i", { class: "mix-key-ideal" }), "Ideal do mês"),
          el("span", {}, el("i", { class: "mix-key-over" }), "Acima do ideal")) : null),
      (mixBox.append(...[
        ov.mix_motivo ? el("p", { class: "mix-why" }, ov.mix_motivo) : null,
        ...rows, axis,
        opps ? el("p", { class: "mix-opps" }, `+ ${opps} ${opps === 1 ? "oportunidade" : "oportunidades"} no mês, fora da conta do planejado`) : null].filter(Boolean)), mixBox));
  }

  // ---------- Calendário ----------
  function calPost(p) {
    const s = G.calStatus(data, p);
    return el("button", {
      class: "cal-post", type: "button", "data-ed": p.editoria || "",
      onclick: () => goTo(p.id),
    }, el("b", {}, el("i", { class: `dot ${s}` }), isOpp(p) ? el("em", { class: "opp-mark", title: "Oportunidade" }, "⚡") : null, p.title),
      el("span", {}, [G.formatLabel(p), edName(p.editoria)].filter(Boolean).join(" · ")));
  }

  function calendar() {
    if (!data.posts.length) return null;
    const first = G.fmtDate(data.posts[0].post_date);
    const last = G.fmtDate(data.posts[data.posts.length - 1].post_date);
    const byDay = {};
    for (const p of data.posts) (byDay[p.post_date] ||= []).push(p);
    const key = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

    // só as semanas que têm posts
    const start = new Date(first); start.setDate(start.getDate() - start.getDay());
    const end = new Date(last); end.setDate(end.getDate() + (6 - end.getDay()));
    const cells = [];
    for (let d = new Date(start); d <= end; d.setDate(d.getDate() + 1)) {
      const posts = byDay[key(d)];
      const inRange = d >= first && d <= last;
      cells.push(el("div", { class: `cal-day ${posts ? "has" : ""} ${inRange ? "" : "out"} ${!posts && inRange ? "empty-day" : ""}` },
        el("div", { class: "cal-num" }, el("b", {}, d.getDate())),
        posts ? posts.map(calPost) : null));
    }
    const list = Object.entries(byDay).map(([k, posts]) => {
      const d = G.fmtDate(k);
      return el("div", { class: "row-day" },
        el("div", {}, el("b", {}, d.getDate()), G.DOW[d.getDay()]),
        el("div", { class: "posts" }, posts.map(calPost)));
    });

    return el("section", { class: "block wrap reveal", id: "calendario" },
      el("div", { class: "sec-head" },
        el("div", { class: "cal-title" }, el("div", { class: "eyebrow" }, "O mês num relance · toque num post para ir até ele"),
          el("h2", {}, `${G.MONTHS[first.getMonth()][0].toUpperCase()}${G.MONTHS[first.getMonth()].slice(1)} ${first.getFullYear()}`)),
        G.calLegend()),
      el("div", { class: "cal" },
        el("div", { class: "cal-grid" }, G.DOW.map((d) => el("div", { class: "cal-dow" }, d)), cells),
        el("div", { class: "cal-list" }, list)));
  }

  // ---------- Cards ----------
  function stageContent(post, stage, st) {
    if (stage === "pauta") return el("div", { class: "stack-0" },
      el("div", { class: "content-box" }, el("span", { class: "eyebrow" }, "Pauta"),
        st.status === "aprovado" ? "Pauta aprovada. O post com a legenda aparece aqui quando estiver pronto." : "Aprove o tema e o direcional ao lado. Depois vem o post pronto, com a legenda."),
      G.refsView(post.refs, data.urls, (paths, i) => lightbox(paths, i)));
    if (!st.version) return null;
    // Copy = texto da arte · Legenda = texto do post. Aprovados juntos.
    if (stage === "copy") return el("div", { class: "stack-0" },
      el("div", { class: "content-box" }, el("span", { class: "eyebrow" }, `Texto da arte · versão ${st.version.number}`), st.version.copy_text || ""),
      st.version.caption_text ? el("div", { class: "content-box" }, el("span", { class: "eyebrow" }, "Legenda do post"), st.version.caption_text) : null);
    const paths = pathsFor(post, st.version);
    // A copy mais recente aparece junto da arte, para o cliente avaliar a peça completa
    const cp = G.latestVersion(data.versions, post.id, "copy");
    return el("div", { class: "stack-0" },
      cp?.caption_text ? el("div", { class: "content-box" }, el("span", { class: "eyebrow" }, "Legenda do post"), cp.caption_text) : null,
      el("div", { class: "eyebrow" }, isOpp(post) ? `Post pronto · versão ${st.version.number}` : `Post · versão ${st.version.number}`),
      paths.length > 1 ? el("div", { class: "slides-hint" }, `${paths.length} ${post.format === "stories" ? "telas" : "lâminas"} · arraste para o lado · toque para ampliar`) : el("div", { class: "slides-hint" }, "Toque para ampliar"),
      el("div", { class: `slides${paths.length > 1 ? " multi" : ""}` }, paths.map((p, i) => {
        const url = data.urls[p];
        const media = /\.mp4$/i.test(p)
          ? el("video", { src: url, controls: true, preload: "metadata" })
          : el("img", { src: url, alt: `Lâmina ${i + 1}`, loading: "lazy", onclick: () => lightbox(paths, i) });
        return el("div", { class: "slide" }, media,
          paths.length > 1
            ? el("textarea", { "data-slide": String(i), placeholder: `Obs. da lâmina ${i + 1}`, maxlength: "500" }) : null);
      })), storyPeek(post));
  }
  // Carrossel tem lâminas e Stories tem telas. Fora disso é uma arte só: se chegar mais de uma, vale a primeira.
  const pathsFor = (post, v) => ["carrossel", "stories"].includes(post.format) ? (v.asset_paths || []) : (v.asset_paths || []).slice(0, 1);

  // ---------- Stories do mesmo card ----------
  const storyArte = (post) => post.story ? G.stageState(data, post.story, "arte") : null;
  const atText = (iso) => { const t = new Date(iso); return `${G.dayLong(t)}, às ${G.hm(t)}`; };
  const OFFSET = { 0: "Sai junto com o feed", 60: "Sai 1h depois do feed", 120: "Sai 2h depois do feed" };
  const storyWhen = (s) => s.scheduled_at ? `Sai em ${atText(s.scheduled_at)}` : OFFSET[s.story_offset] || "Sai depois do feed";

  // Prévia do Stories junto da arte do feed
  function storyPeek(post) {
    const v = storyArte(post)?.version;
    if (!v) return null;
    const s = post.story, paths = v.asset_paths || [], first = paths[0];
    const thumb = /\.mp4$/i.test(first) ? el("video", { src: data.urls[first], controls: true, playsinline: true, preload: "metadata" })
      : el("button", { type: "button", class: "thumb-zoom", "aria-label": "Ampliar o Stories", onclick: () => lightbox(paths, 0) },
        el("img", { src: data.urls[first], alt: "Tela do Stories" }), paths.length > 1 ? el("span", { class: "vai-n" }, `${paths.length} telas`) : null);
    const st = G.stageState(data, s, "arte").status;
    return el("section", { class: "vai" }, thumb, el("div", {},
      s.interactive ? el("span", { class: "kpill c-mao" }, s.publish_status === "publicado" ? "Postado" : "Vocês postam") : null,
      el("h4", {}, "Vai também no Stories"),
      el("p", {}, s.publish_status === "publicado" ? "Já está no ar." : `${storyWhen(s)}${s.interactive ? `, com ${({ enquete: "enquete", link: "link", pergunta: "caixa de perguntas" })[s.sticker_kind] || "interação"}` : ""}.`),
      st === "reprovado" ? el("p", {}, "Vocês pediram ajuste nesta peça.") : null));
  }

  // Stories com interação, já aprovado: o cliente baixa as telas e posta pelo celular
  const manualStory = (post) => {
    const s = post.format === "stories" ? post : post.story;
    return s?.interactive && G.stageState(data, s, "arte").status === "aprovado" ? s : null;
  };
  function handoff(post) {
    const s = manualStory(post);
    if (!s) return null;
    const paths = G.stageState(data, s, "arte").version.asset_paths || [];
    const n = paths.length, telas = n > 1 ? `as ${n} telas` : "a tela";
    const msg = el("p", { class: "msg", role: "status" });
    const say = (t, bad) => { msg.className = `msg${bad ? " err" : ""}`; msg.textContent = t; };
    const mark = (done, label, cls) => el("button", { class: `btn ${cls}`, type: "button", onclick: async (e) => {
      const b = e.currentTarget; b.disabled = true; say("Salvando…");
      try { data = { ...data, ...(await api("POST", { post_id: s.id, done }, "stories")) }; refresh(post.id); }
      catch (err) { b.disabled = false; say(err.message, true); }
    } }, label);
    if (s.publish_status === "publicado") return el("div", { class: "mao" }, el("div", { class: "res" }, el("b", {}, "Stories postado"), "Obrigado por avisar."), mark(false, "Desfazer", "ghost"), msg);

    // As telas são buscadas uma vez. No celular abre o menu de compartilhar, que tem "Salvar imagem" (vai para as fotos).
    let files = null;
    const dl = el("button", { class: "btn dark", type: "button" }, `Baixar ${telas} do Stories`);
    const label = dl.textContent;
    const share = matchMedia("(pointer: coarse)").matches;
    dl.addEventListener("click", async () => {
      dl.disabled = true; say("");
      try {
        if (!files) {
          dl.textContent = "Preparando…";
          files = await Promise.all(paths.map(async (path, i) => {
            const r = await fetch(data.urls[path]);
            if (!r.ok) throw new Error("O link da imagem expirou. Recarregue a página.");
            const b = await r.blob();
            return new File([b], `stories-${String(i + 1).padStart(2, "0")}.${path.split(".").pop()}`, { type: b.type });
          }));
        }
        if (share && navigator.canShare?.({ files })) {
          try { await navigator.share({ files }); }
          catch (e) {
            // O iPhone só abre o menu logo depois do toque: com as telas prontas, o segundo toque resolve
            if (e.name === "NotAllowedError") { dl.textContent = "Pronto. Toque para salvar"; dl.disabled = false; return; }
            if (e.name !== "AbortError") throw e;
          }
        } else {
          for (const f of files) {
            const a = el("a", { href: URL.createObjectURL(f), download: f.name });
            document.body.append(a); a.click(); a.remove();
            setTimeout(() => URL.revokeObjectURL(a.href), 30000);
            await new Promise((r) => setTimeout(r, 300)); // o navegador ignora downloads colados um no outro
          }
        }
      } catch (e) { say(e.message || "Não foi possível baixar.", true); }
      dl.textContent = label; dl.disabled = false;
    });
    const cal = s.scheduled_at && new Date(s.scheduled_at) > new Date() ? el("button", { class: "btn ghost", type: "button", onclick: () => reminder(s, telas) }, "Pôr lembrete no calendário") : null;

    const kind = s.sticker_kind;
    const link = post !== s && /^https:\/\/(www\.)?instagram\.com\//.test(post.ig_permalink || "") ? post.ig_permalink : null;
    const copyBtn = el("button", { class: "btn ghost", type: "button" }, "Copiar");
    copyBtn.addEventListener("click", async () => {
      try { await navigator.clipboard.writeText(link); copyBtn.textContent = "Copiado ✓"; setTimeout(() => { copyBtn.textContent = "Copiar"; }, 1800); }
      catch { say(link); }
    });
    const what = ({ enquete: "a enquete", link: "a figurinha de link", pergunta: "a caixa de perguntas" })[kind] || "a figurinha";
    const wantLink = kind === "link" && !s.sticker_detail && post !== s;
    // "Já postei" só perto da hora (2h antes): marcado cedo demais por engano, ninguém seria avisado depois
    const waiting = s.scheduled && s.publish_status === "manual" && new Date(s.scheduled_at) - Date.now() < 2 * 3600000;
    return el("div", { class: "mao" },
      el("h4", {}, waiting && new Date(s.scheduled_at) <= new Date() ? "Hora de postar o Stories" : "O Stories é com vocês"),
      s.scheduled_at ? el("p", {}, `Marcado para ${atText(s.scheduled_at)}.`) : el("p", {}, "A Garten ainda vai confirmar o horário."),
      el("ol", { class: "steps" },
        el("li", {}, el("b", {}, `Baixe ${telas}`), dl),
        el("li", {}, el("b", {}, `Poste no Instagram com ${what}`),
          s.sticker_detail ? el("p", { class: "sv-pre" }, s.sticker_detail) : null,
          wantLink && link ? el("div", { class: "copyline" }, el("span", {}, "Link do post do feed"), copyBtn) : null,
          wantLink && !link ? el("p", {}, "O link do post do feed aparece aqui quando ele for publicado.") : null),
        waiting ? el("li", {}, el("b", {}, "Volte aqui e confirme"), mark(true, "Já postei", "ok")) : null),
      cal, msg);
  }

  // Lembrete no calendário do celular (.ics), com alarme na hora
  function reminder(s, telas) {
    const z = (d) => d.toISOString().replace(/[-:]|\.\d{3}/g, "");
    const esc = (t) => String(t).replace(/([\\;,])/g, "\\$1").replace(/\r?\n/g, "\\n");
    const at = new Date(s.scheduled_at);
    const page = `${location.origin}${location.pathname}?m=${encodeURIComponent(slug)}&p=${s.parent_id || s.id}#k=${encodeURIComponent(token)}`;
    const ics = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Garten//Stories//PT", "BEGIN:VEVENT",
      `UID:stories-${s.id}@garten`, `DTSTAMP:${z(new Date())}`, `DTSTART:${z(at)}`, `DTEND:${z(new Date(at.getTime() + 15 * 60000))}`,
      `SUMMARY:${esc(`Postar Stories: ${s.title}`)}`, `DESCRIPTION:${esc(`Baixe ${telas} e veja o que colocar na figurinha: ${page}`)}`, `URL:${page}`,
      "BEGIN:VALARM", "ACTION:DISPLAY", "TRIGGER:PT0S", `DESCRIPTION:${esc(`Postar Stories: ${s.title}`)}`, "END:VALARM", "END:VEVENT", "END:VCALENDAR"].join("\r\n");
    const url = URL.createObjectURL(new Blob([ics], { type: "text/calendar;charset=utf-8" }));
    const a = el("a", { href: url, download: "postar-stories.ics" });
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  }

  const lightbox = (paths, start) => G.lightbox(paths, start, data.urls);

  function decideForm(post, stage, st) {
    if (stage !== "pauta" && !st.version) return null;
    // Post casado: cada peça tem a sua resposta. "ambos" enquanto as duas esperam; depois, só a que falta.
    const sSt = stage === "arte" && storyArte(post)?.version ? storyArte(post) : null;
    const awaits = (p, x) => !G.isLocked(p) && (!x.last || ["contestado", "pendente"].includes(x.last.status));
    const openFeed = awaits(post, st), openStory = !!sSt && awaits(post.story, sSt);
    if (G.isLocked(post) && (!sSt || G.isLocked(post.story))) return el("div", { class: "stack-0" },
      sSt && post.scheduled_at && !G.isOut(post) ? el("div", { class: "res" }, el("b", {}, "Tudo aprovado"),
        `O feed sai sozinho em ${atText(post.scheduled_at)}.`, post.story.scheduled_at && !G.isOut(post.story)
          ? ` O Stories ${post.story.interactive ? "é com vocês" : "sai sozinho"} em ${atText(post.story.scheduled_at)}.` : null) : null,
      handoff(post),
      G.isOut(post) ? null : el("p", { class: "msg" }, "Post agendado. Mudanças agora viram pedido de alteração com a agência."));
    if (stage === "pauta" && G.pauteLocked(data, post)) return el("p", { class: "msg" }, "A arte já subiu, então a pauta está travada.");

    let actor = store.get("garten-approver") || "";
    const whoBtns = data.approvers.map((a) => el("button", {
      type: "button", "aria-pressed": String(actor === a.slug),
      onclick: (e) => {
        actor = a.slug; store.set("garten-approver", a.slug);
        whoBtns.forEach((b) => b.setAttribute("aria-pressed", String(b === e.currentTarget)));
      },
    }, a.name));
    const note = el("textarea", { placeholder: "Observação ou motivo do ajuste", maxlength: "1500" });
    const msg = el("p", { class: "msg", role: "status" });
    // Feed ainda sem versão nova depois de um ajuste: quem responde é só a peça aberta
    let part = !sSt ? "feed" : openFeed && openStory ? "ambos" : openStory ? "stories" : openFeed ? "feed" : G.isLocked(post) ? "stories" : G.isLocked(post.story) ? "feed" : "ambos";
    const both = part === "ambos";
    let adjPart = both ? null : part;
    const pick = both ? el("div", { class: "fld piece-pick", hidden: true }, el("span", { class: "lb" }, "O ajuste é em qual peça?"),
      el("div", { class: "seg", role: "group", "aria-label": "Peça com ajuste" }, [["feed", "Feed"], ["stories", "Stories"], ["ambos", "As duas"]].map(([v, t]) =>
        el("button", { type: "button", "aria-pressed": "false", onclick: (e) => {
          adjPart = v; [...e.currentTarget.parentNode.children].forEach((b) => b.setAttribute("aria-pressed", String(b === e.currentTarget)));
        } }, t)))) : null;
    const ok = el("button", { class: "btn ok", type: "button" }, both ? "Aprovar os dois" : sSt ? (part === "stories" ? "Aprovar o Stories" : "Aprovar o feed") : "Aprovar");
    const bad = el("button", { class: "btn bad", type: "button" }, "Pedir ajuste");

    async function send(status) {
      msg.className = "msg";
      if (!actor) { msg.className = "msg err"; msg.textContent = "Quem está respondendo?"; return; }
      if (status === "reprovado" && !adjPart) { msg.className = "msg err"; msg.textContent = "Escolha em qual peça é o ajuste."; return; }
      if (status === "reprovado" && note.value.trim().length < 3) { msg.className = "msg err"; msg.textContent = "Conte o que precisa ajustar."; note.focus(); return; }
      const slide_notes = {};
      form.closest(".card-side, .sv")?.querySelectorAll("textarea[data-slide]").forEach((t) => {
        if (t.value.trim()) slide_notes[t.dataset.slide] = t.value.trim();
      });
      ok.disabled = bad.disabled = true; msg.textContent = "Salvando…";
      try {
        data = { ...data, ...(await api("POST", { post_id: post.id, stage, status, actor, note: note.value, slide_notes, part: status === "reprovado" ? adjPart : part })) };
        // Retorno do clique: o botão confirma antes do card trocar de estado
        const btn = status === "aprovado" ? ok : bad;
        btn.classList.add("done"); btn.textContent = status === "aprovado" ? "Aprovado ✓" : "Ajuste enviado ✓";
        msg.textContent = "";
        if (!reduce) await new Promise((r) => setTimeout(r, 520));
        refresh(post.id);
        document.querySelector(`#post-${post.id} .decided`)?.classList.add("just");
        if (solo) G.scrollTo(0); // a confirmação fica logo abaixo do cabeçalho
        const next = document.querySelector("#dock .btn.dark");
        if (next && !next.disabled) next.classList.add("nudge");
      } catch (e) { msg.className = "msg err"; msg.textContent = e.message; ok.disabled = bad.disabled = false; }
    }
    ok.addEventListener("click", () => send("aprovado"));
    bad.addEventListener("click", () => {
      if (pick?.hidden && !solo) { pick.hidden = false; msg.className = "msg"; msg.textContent = "Escolha a peça, conte o que mudar e toque de novo em Pedir ajuste."; return; }
      // No link de um post o campo de observação só aparece quando pedem ajuste
      if (solo && !form.classList.contains("is-adjusting")) { setAdjusting(true); note.focus({ preventScroll: true }); return; }
      send("reprovado");
    });
    const back = solo ? el("button", { class: "btn ghost", type: "button", onclick: () => { setAdjusting(false); bad.focus(); } }, "Voltar") : null;
    function setAdjusting(on) {
      form.classList.toggle("is-adjusting", on);
      form.closest(".sv")?.classList.toggle("is-adjusting", on);
      if (pick) pick.hidden = !on;
      bad.textContent = on ? "Enviar ajuste" : "Pedir ajuste";
      msg.className = "msg"; msg.textContent = "";
    }
    const form = el("div", { class: "decide" },
      el("div", { class: "eyebrow" }, "Resposta da Garten"),
      el("div", { class: "who", role: "group", "aria-label": "Quem está respondendo" }, whoBtns), pick, note, el("div", { class: "decide-row" }, ok, back, bad), msg);
    const last = openFeed || !openStory ? st.last : null;
    // Só o Stories espera resposta: diz o que já foi resolvido no feed
    if (openStory && !openFeed) return el("div", { class: "stack-0" },
      el("p", { class: "msg" }, st.last?.status === "reprovado" ? "O feed está em ajuste. Falta a resposta do Stories." : "O feed já está aprovado. Falta a resposta do Stories."), form);
    if (openFeed && sSt && !openStory && sSt.last) form.prepend(el("p", { class: "msg" }, sSt.last.status === "reprovado" ? "O Stories está em ajuste. Falta a resposta do feed." : "O Stories já está aprovado. Falta a resposta do feed."));
    if (!last || openFeed || last.status === "contestado" || last.status === "pendente") return form;

    // Já decidido: mostra a decisão e esconde o formulário até pedirem para mudar
    const who = G.actorName(data, last.actor);
    const date = new Date(last.created_at).toLocaleDateString("pt-BR", { day: "numeric", month: "short" });
    const notes = Object.entries(last.slide_notes || {});
    const change = el("button", { class: "btn ghost", type: "button" }, "Mudar resposta");
    const sLast = sSt?.last;
    const summary = el("div", { class: `decided ${sLast?.status === "reprovado" ? "reprovado" : last.status}` },
      last.status === "aprovado"
        ? el("b", {}, `${sSt ? "Feed aprovado" : "Aprovado"} por ${who} · ${date}`)
        : el("b", {}, `${who} pediu ajuste${sSt ? " no feed" : ""} · ${date}`),
      last.status === "reprovado" && last.note ? el("p", {}, last.note) : null,
      last.status === "reprovado" && notes.length ? el("ul", {}, notes.map(([k, v]) => el("li", {}, `Lâmina ${Number(k) + 1}: ${v}`))) : null,
      sLast ? el("b", {}, sLast.status === "aprovado" ? `Stories aprovado por ${G.actorName(data, sLast.actor)}` : `${G.actorName(data, sLast.actor)} pediu ajuste no Stories`) : null,
      sLast?.status === "reprovado" && sLast.note && sLast.note !== last.note ? el("p", {}, sLast.note) : null,
      last.status === "reprovado" || sLast?.status === "reprovado" ? el("p", { class: "msg" }, "A Garten está preparando a nova versão. Ela aparece aqui para vocês aprovarem.") : null,
      change);
    const wrap = el("div", { class: "stack-0" }, summary, handoff(post));
    change.addEventListener("click", () => {
      wrap.closest(".card-side")?.classList.remove("is-decided");
      wrap.replaceChildren(form);
    });
    return wrap;
  }

  function statusPill(post) {
    const cs = G.calStatus(data, post), summ = G.postSummary(data, post);
    return el("span", { class: `pill ${cs}` }, cs === "agendado" ? "Agendado" : cs === "publicado" ? "Publicado" : LABEL[summ] || summ);
  }

  function card(post) {
    const d = G.fmtDate(post.post_date);
    const states = Object.fromEntries(G.STAGES.map((s) => [s.key, G.stageState(data, post, s.key)]));
    const opp = isOpp(post);
    const current = opp ? "arte" : (openTab[post.id] === "pauta" ? "pauta" : states.arte.version ? "arte" : "pauta");
    const st = states[current];
    const longDate = d.toLocaleDateString("pt-BR", { weekday: "long", day: "numeric", month: "long" });

    const tabs = opp
      ? [el("div", { class: "stage-tab", "aria-selected": "true" }, "Post pronto", el("span", { class: `pill ${states.arte.status}` }, LABEL[states.arte.status]))]
      : G.STAGES.filter((s) => s.key !== "copy").map((s) => el("button", {
      class: "stage-tab", type: "button", role: "tab", "aria-selected": String(s.key === current),
      disabled: s.key !== "pauta" && !states[s.key].version,
      onclick: () => { openTab[post.id] = s.key; refresh(post.id); },
    }, s.key === "arte" ? "Post" : s.label, el("span", { class: `pill ${states[s.key].status}` }, LABEL[states[s.key].status])));

    const sw = current === "arte" && ["pendente", "contestado"].includes(storyArte(post)?.status);
    const decided = st.last && ["aprovado", "reprovado"].includes(st.last.status) && !post.scheduled && !sw;
    const side = el("div", { class: `card-side${decided ? " is-decided" : ""}` },
      el("div", { class: "stages", role: "tablist" }, tabs),
      el("div", { class: "stage-body" },
        opp && !st.version ? el("div", { class: "content-box" }, el("span", { class: "eyebrow" }, "Em produção"), "Estamos finalizando este post. Ele aparece aqui pronto para aprovação.") : stageContent(post, current, st),
        st.last?.status === "contestado" ? el("p", { class: "msg" }, "A agência contestou o ajuste. Veja o argumento no histórico e decida de novo.") : null,
        decideForm(post, current, st),
        adminSb ? G.statusSelect(adminSb, data, post, async () => {
          data = { ...data, ...(await api("GET")) }; refresh(post.id);
        }) : null,
        G.historyList(data, st.decisions), current === "arte" && post.story ? G.historyList(data, storyArte(post).decisions, "Stories") : null));

    const checklist = post.checklist || [];
    // Regra: aprovado, agendado ou publicado começa fechado; o resto (sua vez, ajuste, discussão, em produção) aberto
    const cs = G.calStatus(data, post);
    // Stories que o cliente ainda vai postar também fica aberto: é onde ele baixa as telas
    const toPost = manualStory(post);
    const open = post.id in openCards ? openCards[post.id] : !["aprovado", "agendado", "publicado"].includes(cs) || (!!toPost && toPost.publish_status !== "publicado");
    const pill = statusPill(post);
    const toggle = el("button", { class: "card-toggle", type: "button", "aria-expanded": String(open), "aria-controls": `post-${post.id}`,
      onclick: () => toggleCard(post.id, !open) },
      pill,
      el("span", { class: "card-toggle-txt" }, open ? "Recolher" : "Ver post"), el("i", { "aria-hidden": "true" }, "⌄"));
    return el("article", { class: `card reveal${opp ? " is-opp" : ""}${open ? "" : " is-closed"}`, id: `post-${post.id}`, "data-status": G.postSummary(data, post), "data-opp": opp ? "1" : null },
      el("div", { class: "date-col" }, el("b", {}, d.getDate()), el("span", {}, `${G.DOW[d.getDay()]} · ${G.MONTHS[d.getMonth()]}`)),
      el("div", { class: `card-body${current === "arte" && st.version ? " art-mode" : ""}` },
        el("div", { class: "card-main" },
          opp ? el("div", { class: "meta" }, oppBadge(post), deadlineChip(post)) : null,
          el("div", { class: "card-title" }, el("h3", {}, post.title), toggle),
          el("div", { class: "meta" },
            el("span", { class: "mono" }, longDate[0].toUpperCase() + longDate.slice(1)),
            el("span", { class: "chip" }, G.formatLabel(post)),
            post.editoria ? el("span", { class: "chip ed" }, edName(post.editoria)) : null,
            post.theme ? el("span", {}, post.theme) : null,
            post.publish_status === "publicado" ? el("span", { class: "chip pub" }, "Publicado")
              : post.scheduled ? el("span", { class: "chip lock" }, "Agendado") : null),
          post.objective ? el("p", { class: "objective" }, `Objetivo: ${post.objective}`) : null,
          post.direction ? el("p", { class: "direction" }, post.direction) : null,
          checklist.length ? el("div", { class: "must" }, el("div", { class: "eyebrow" }, "O que precisa constar na peça"),
            el("ul", {}, checklist.map((c) => el("li", {}, c)))) : null),
        open ? side : null));
  }

  // ---------- Barra fixa ----------
  // Abre/fecha com animação de altura; ao abrir, a tela acompanha e centraliza o card
  function toggleCard(id, open, { follow = true } = {}) {
    const old = document.getElementById(`post-${id}`);
    const fromH = old?.querySelector(".card-body")?.offsetHeight || 0;
    openCards[id] = open; refresh(id);
    const n = document.getElementById(`post-${id}`); if (!n) return;
    const body = n.querySelector(".card-body"); const toH = body.offsetHeight;
    if (!reduce && fromH) {
      const ease = "cubic-bezier(.7,0,.25,1)"; // arranca devagar, acelera e pousa macio
      body.animate([{ height: `${fromH}px` }, { height: `${toH}px` }], { duration: 480, easing: ease });
      n.querySelector(".card-toggle i")?.animate([{ transform: open ? "none" : "rotate(180deg)" }, { transform: open ? "rotate(180deg)" : "none" }], { duration: 300, easing: ease });
      if (open) n.querySelectorAll(".card-side, .objective, .direction, .must").forEach((x, i) =>
        x.animate([{ opacity: 0, transform: "translateY(10px)" }, { opacity: 1, transform: "none" }], { duration: 360, delay: 200 + i * 40, easing: ease, fill: "backwards" }));
    }
    if (!open || !follow) return;
    followCard(n);
  }

  // Acompanha o card enquanto ele cresce (animação + imagens carregando).
  // Cabe na tela: centraliza. Não cabe: título no topo. Para se a pessoa rolar por conta própria.
  let followStop = null;
  function followCard(n) {
    followStop?.();
    const target = () => {
      const h = n.getBoundingClientRect().height;
      return h < innerHeight - 40 ? G.scrollTo(n, { block: "center" }) : G.scrollTo(n, { offset: 20 });
    };
    let t; const ro = new ResizeObserver(() => { clearTimeout(t); t = setTimeout(target, 60); });
    const quit = () => followStop?.();
    followStop = () => { ro.disconnect(); clearTimeout(t); clearTimeout(end); removeEventListener("wheel", quit); removeEventListener("touchmove", quit); followStop = null; };
    const end = setTimeout(() => followStop?.(), 2500);
    ro.observe(n);
    addEventListener("wheel", quit, { passive: true }); addEventListener("touchmove", quit, { passive: true });
    setTimeout(target, 500); // fim da animação de altura
  }

  function goTo(id) {
    if (document.getElementById(`post-${id}`)?.classList.contains("is-closed")) { toggleCard(id, true); return; }
    const n = document.getElementById(`post-${id}`); if (n) G.scrollTo(n);
  }
  function dock() {
    const c = counts();
    const next = el("button", { class: "btn dark", type: "button", disabled: c.pendente === 0 }, c.pendente ? "Próximo sem resposta" : "Tudo respondido ✓");
    next.addEventListener("click", () => {
      const pend = [...document.querySelectorAll('.card[data-status="pendente"]')];
      // oportunidades pendentes têm prioridade; depois, o próximo pendente abaixo da tela
      const notHere = (n) => Math.abs(n.getBoundingClientRect().top) > 80;
      const after = pend.find((n) => n.dataset.opp && notHere(n))
        || pend.find((n) => n.getBoundingClientRect().top > 80) || pend[0];
      if (after) G.scrollTo(after);
    });
    const up = el("button", { class: "btn ghost", type: "button", onclick: () => { const c = document.getElementById("calendario"); if (c) G.scrollTo(c); } }, "↑ Calendário");
    const hidden = window.scrollY < (document.querySelector(".hero")?.offsetHeight || 0) - 80;
    return el("div", { class: `dock${hidden ? " hide" : ""}`, id: "dock", role: "region", "aria-label": "Progresso do mês" },
      el("div", { class: "counts" },
        el("span", { class: "count" }, el("b", {}, c.aprovado), " aprovados"),
        el("span", { class: "count" }, el("b", {}, c.ajuste), " com ajuste"),
        el("span", { class: "count" }, el("b", {}, c.pendente), " sem resposta")),
      up, next);
  }

  function observe() {
    const io = "IntersectionObserver" in window ? new IntersectionObserver((es) => {
      es.forEach((e) => { if (e.isIntersecting) { e.target.classList.add("in"); io.unobserve(e.target); } });
    }, { threshold: 0.06 }) : null;
    document.querySelectorAll(".reveal:not(.in)").forEach((n) => io ? io.observe(n) : n.classList.add("in"));
  }

  // Re-render parcial: card alterado, calendário e barra, sem pular a página
  function refresh(postId) {
    const post = data.posts.find((p) => p.id === postId);
    const old = document.getElementById(`post-${postId}`);
    if (post && old) { const n = solo ? soloView(post) : card(post); n.classList.add("in"); old.replaceWith(n); }
    const cal = document.getElementById("calendario"); const nc = calendar();
    if (cal && nc) { nc.classList.add("in"); cal.replaceWith(nc); applyCalendarFilter(); }
    document.getElementById("dock")?.replaceWith(dock());
    document.getElementById("todo")?.replaceWith(todo());
  }

  // ---------- Link de um post: a página é a publicação ----------
  // Arte em destaque, legenda como o seguidor vai ler e a resposta sempre à mão.
  let soloAt = 0;             // lâmina aberta (sobrevive ao re-render)
  const soloSeen = new Set(); // lâminas já vistas nesta visita

  function soloMedia(post, version, answering) {
    const paths = pathsFor(post, version);
    const many = paths.length > 1;
    const track = el("div", { class: "sv-track", tabindex: many ? "0" : null, role: "group", "aria-label": many ? `Lâminas do carrossel, ${paths.length} no total` : "Arte do post" },
      paths.map((p, i) => el("div", { class: "sv-slide" }, /\.mp4$/i.test(p)
        ? el("video", { src: data.urls[p], controls: true, playsinline: true, preload: "metadata" })
        : el("button", { type: "button", class: "sv-zoom", "aria-label": many ? `Ampliar lâmina ${i + 1}` : "Ampliar arte", onclick: () => lightbox(paths, i) },
          el("img", { src: data.urls[p], alt: many ? `Lâmina ${i + 1}` : post.title })))));
    const media = el("div", { class: `sv-art${["reels", "stories"].includes(post.format) ? " tall" : ""}` }, el("div", { class: "sv-stage" }, track));
    if (!many) return { media, notes: null, left: null };

    const go = (i) => track.scrollTo({ left: Math.max(0, Math.min(paths.length - 1, i)) * track.clientWidth, behavior: reduce ? "auto" : "smooth" });
    const prev = el("button", { type: "button", class: "sv-nav prev", "aria-label": "Lâmina anterior", onclick: () => go(soloAt - 1) }, "‹");
    const next = el("button", { type: "button", class: "sv-nav next", "aria-label": "Próxima lâmina", onclick: () => go(soloAt + 1) }, "›");
    const count = el("span", { class: "sv-count" });
    const dots = paths.map((_, i) => el("button", { type: "button", class: "kc-dot", "aria-label": `Ir para lâmina ${i + 1}`, onclick: () => go(i) }));
    media.firstChild.append(prev, next, count);
    media.append(el("div", { class: "sv-dots" }, dots));
    // Observação por lâmina: um campo por vez, o da lâmina que está na tela
    const notes = answering ? el("div", { class: "sv-notes" }, paths.map((_, i) =>
      el("textarea", { "data-slide": String(i), maxlength: "500", placeholder: `Só da lâmina ${i + 1} (opcional)`, "aria-label": `Observação da lâmina ${i + 1}` }))) : null;
    const left = answering ? el("p", { class: "sv-left", role: "status" }) : null;
    const paint = () => {
      soloSeen.add(soloAt);
      count.textContent = `${soloAt + 1}/${paths.length}`;
      prev.disabled = soloAt === 0; next.disabled = soloAt === paths.length - 1;
      dots.forEach((d, i) => { d.classList.toggle("on", i === soloAt); i === soloAt ? d.setAttribute("aria-current", "true") : d.removeAttribute("aria-current"); });
      if (notes) [...notes.children].forEach((t, i) => { t.hidden = i !== soloAt; });
      if (left) {
        const n = paths.filter((_, i) => !soloSeen.has(i)).length;
        const text = n ? (n === 1 ? "Falta 1 lâmina para ver" : `Faltam ${n} lâminas para ver`) : "";
        if (left.textContent !== text) left.textContent = text;
      }
    };
    let raf = 0;
    track.addEventListener("scroll", () => { cancelAnimationFrame(raf); raf = requestAnimationFrame(() => {
      const i = Math.round(track.scrollLeft / Math.max(1, track.clientWidth));
      if (i !== soloAt) { soloAt = i; paint(); }
    }); });
    track.addEventListener("keydown", (e) => {
      if (e.key === "ArrowRight") { e.preventDefault(); go(soloAt + 1); }
      if (e.key === "ArrowLeft") { e.preventDefault(); go(soloAt - 1); }
    });
    soloAt = Math.min(soloAt, paths.length - 1);
    paint();
    if (soloAt) { const i = soloAt; requestAnimationFrame(() => { track.scrollLeft = i * track.clientWidth; }); }
    return { media, notes, left };
  }

  function soloView(post) {
    const arte = G.stageState(data, post, "arte");
    const stage = isOpp(post) || arte.version ? "arte" : "pauta";
    const st = stage === "arte" ? arte : G.stageState(data, post, "pauta");
    const caption = G.latestVersion(data.versions, post.id, "copy")?.caption_text;
    const day = G.fmtDate(post.post_date).toLocaleDateString("pt-BR", { day: "numeric", month: "long" });
    const when = post.publish_status === "publicado" ? `publicado em ${day}` : post.scheduled ? `agendado para ${day}` : `sai em ${day}`;
    const storyOpen = stage === "arte" && post.story && !G.isLocked(post.story) && ["pendente", "contestado"].includes(storyArte(post).status);
    const answering = storyOpen || (!post.scheduled && !["aprovado", "reprovado"].includes(st.last?.status));
    const m = stage === "arte" && st.version ? soloMedia(post, st.version, !post.scheduled) : null;

    const checklist = post.checklist || [];
    const brief = [
      post.objective ? el("p", {}, el("b", {}, "Objetivo: "), post.objective) : null,
      post.direction ? el("p", { class: "sv-pre" }, post.direction) : null,
      checklist.length ? el("div", {}, el("b", {}, "O que precisa constar na peça"), el("ul", {}, checklist.map((c) => el("li", {}, c)))) : null,
      G.refsView(post.refs, data.urls, (paths, i) => lightbox(paths, i)),
    ].filter(Boolean);

    const head = el("div", { class: "sv-head" },
      el("span", { class: "sv-avatar" }, el("img", { src: "assets/simbolo-solido.svg", alt: "" })),
      el("div", {}, el("b", {}, "garten"),
        el("span", {}, [G.formatLabel(post), when, st.version?.number > 1 ? `versão ${st.version.number}` : null].filter(Boolean).join(" · "))),
      statusPill(post));
    const decision = decideForm(post, stage, st);
    const form = decision?.matches(".decide") ? decision : decision?.querySelector(".decide");
    if (m && form) form.querySelector(".decide-row").before(...[m.notes].filter(Boolean));
    if (m?.left && form) form.prepend(m.left);

    const body = el("div", { class: "sv-body" },
      deadlineChip(post),
      m && caption ? el("div", { class: "sv-pre sv-caption" }, caption) : null,
      m ? storyPeek(post) : null,
      m && brief.length ? el("details", { class: "sv-brief" }, el("summary", {}, "Ver briefing"), el("div", {}, el("p", { class: "sv-title" }, post.title), brief)) : null,
      !m && stage === "arte" ? el("p", {}, "Estamos finalizando este post. Ele aparece aqui pronto para aprovação.") : null,
      !m && stage === "pauta" ? el("p", {}, st.status === "aprovado" ? "Pauta aprovada. O post com a legenda aparece aqui quando estiver pronto." : "Aprovem o tema e o direcional. Depois vem o post pronto, com a legenda.") : null,
      st.last?.status === "contestado" ? el("p", { class: "msg" }, "A agência contestou o ajuste. Veja o argumento no histórico e decida de novo.") : null,
      G.historyList(data, st.decisions), stage === "arte" && post.story ? G.historyList(data, storyArte(post).decisions, "Stories") : null,
      adminSb ? G.statusSelect(adminSb, data, post, async () => {
        data = { ...data, ...(await api("GET")) }; refresh(post.id);
      }) : null);

    return el("article", { class: `sv${m ? "" : " no-art"}${answering ? "" : " is-answered"}`, id: `post-${post.id}` },
      m ? m.media : el("div", { class: "sv-sheet" }, el("h2", {}, post.title), brief),
      el("div", { class: "sv-side" }, head, body, decision ? el("div", { class: "sv-decision" }, decision) : null));
  }

  function renderSolo() {
    document.body.classList.add("is-solo");
    document.getElementById("top-actions").prepend(el("a", { class: "solo-month", href: monthHref() }, "Ver o mês inteiro"));
    app.replaceChildren(el("main", { class: "wrap solo" }, el("h1", { class: "sr-only" }, solo.title), soloView(solo)));
  }

  function render() {
    app.replaceChildren(
      hero(),
      mixChart() || "",
      calendar() || "",
      el("section", { class: "block wrap" },
        el("div", { class: "eyebrow reveal" }, "Post a post"),
        data.posts.length ? el("div", { class: "cards" }, data.posts.map(card)) : el("p", { class: "empty-state" }, "Nenhum post cadastrado ainda.")),
      data.posts.length ? dock() : "");
    observe();
    const heroEl = document.querySelector(".hero");
    if (heroEl && "IntersectionObserver" in window) {
      new IntersectionObserver(([e]) => document.getElementById("dock")?.classList.toggle("hide", e.isIntersecting), { threshold: 0.15 }).observe(heroEl);
    }
  }

  async function init() {
    if (!slug || !token) {
      gate("Link incompleto", "Peça para a agência reenviar o link do mês.");
      app.querySelector(".gate")?.append(el("p", {}, el("a", { href: "entrar.html", class: "team-link" }, "Sou da equipe · entrar")));
      return;
    }
    try {
      data = await api("GET");
      solo = data.posts.find((p) => p.id === target) || null;
      document.title = `Garten — ${solo ? solo.title : data.month.title}`;
      if (solo) renderSolo();
      else { if (target) showNav(); render(); }
      detectAdmin().catch(() => {});
    } catch (e) { gate("Não foi possível abrir", e.message); }
  }
  init();
})();
