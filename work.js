// Peças compartilhadas entre painel (admin) e Kanban (equipe):
// prévia de versões, comentários internos e upload de arte/copy como rascunho.
window.GWork = (() => {
  const { el } = G;
  const MAX_FILE = 15 * 1024 * 1024;
  const TYPES = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "video/mp4": "mp4" };

  const UPLOAD_TYPES = ["image/png", "image/jpeg", "video/mp4"]; // WEBP não: o Instagram não publica
  const MAX_ARTES = 10; // limite do Instagram por post
  const MAX_OPTIONS = 5; // mesmo limite do banco (versions_cover_regras)
  const optLetter = (i) => String.fromCharCode(65 + i);
  const isVideo = (path) => /\.mp4$/i.test(path || "");
  // Todos os arquivos de uma versão, inclusive as opções que o cliente não vê
  const pathsOf = (v) => [...new Set([...(v.asset_paths || []), ...(v.cover_options || [])])];

  async function signed(sb, paths) {
    if (!paths.length) return {};
    const { data } = await sb.storage.from("artes").createSignedUrls(paths, 3600);
    const out = {};
    for (const s of data || []) if (s.path && s.signedUrl) out[s.path] = s.signedUrl;
    return out;
  }

  function preview(v, urls) {
    if (v.stage === "copy") return el("div", { class: "stack-0" },
      el("div", { class: "content-box" }, el("span", { class: "eyebrow" }, "Texto da arte"), v.copy_text || ""),
      v.caption_text ? el("div", { class: "content-box" }, el("span", { class: "eyebrow" }, "Legenda"), v.caption_text) : null);
    // Sem escolha feita, mostra também as opções; depois, só o que vale
    const list = G.coverPending(v) ? [...v.cover_options, ...(v.asset_paths || [])] : (v.asset_paths || []);
    return el("div", { class: "thumbs" }, list.map((p) => /\.mp4$/i.test(p)
      ? el("video", { src: urls[p], controls: true, preload: "metadata" })
      : el("button", { type: "button", class: "thumb-zoom", "aria-label": "Ampliar arte", onclick: () => G.lightbox(list, list.indexOf(p), urls) },
          el("img", { src: urls[p], alt: "", loading: "lazy" }))));
  }

  const nameOf = (team, email) => (team.find((t) => t.email === email) || {}).name || (email || "").split("@")[0];
  const when = (ts) => new Date(ts).toLocaleString("pt-BR", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" });

  function comments(sb, list, team, postId, onChange) {
    const ta = el("textarea", { maxlength: "1500", placeholder: "Comentário interno (o cliente não vê)" });
    const send = el("button", { class: "btn ghost", type: "button" }, "Comentar");
    const out = el("p", { class: "msg" });
    send.addEventListener("click", async () => {
      const body = ta.value.trim();
      if (!body) return;
      send.disabled = true;
      const { data: email } = await sb.rpc("auth_email");
      const { error } = await sb.from("post_comments").insert({ post_id: postId, body, author_email: email });
      send.disabled = false;
      if (error) { out.className = "msg err"; out.textContent = error.message; return; }
      onChange();
    });
    const mine = list.filter((c) => c.post_id === postId);
    return el("div", { class: "comments" },
      mine.length ? el("ul", { class: "history" }, mine.map((c) => el("li", {},
        el("span", { class: "whoname" }, nameOf(team, c.author_email)), el("time", {}, when(c.created_at)),
        el("div", {}, c.body)))) : null,
      ta, el("div", { class: "row" }, send), out);
  }

  // Confere a assinatura real do arquivo, não só a extensão
  async function sniff(file) {
    const b = new Uint8Array(await file.slice(0, 12).arrayBuffer());
    const hex = [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
    if (hex.startsWith("89504e47")) return "image/png";
    if (hex.startsWith("ffd8ff")) return "image/jpeg";
    if (hex.startsWith("52494646") && hex.slice(16, 24) === "57454250") return "image/webp";
    if (hex.slice(8, 16) === "66747970") return "video/mp4";
    return null;
  }

  // Sobe arte como versão nova. Com mais de uma opção de capa (ou de arte, no post de feed), as opções vão em
  // cover_options e só a escolhida entra em asset_paths, depois, pela mão do admin (choose_cover no banco).
  async function uploadArte(sb, { slug, post, allVersions, options, slides, sent, onProgress }) {
    const total = options.length + slides.length;
    if (!total || Math.min(options.length, 1) + slides.length > MAX_ARTES) throw new Error(`Envie de 1 a ${MAX_ARTES} artes (limite do Instagram).`);
    for (const f of [...options, ...slides]) {
      if (f.size > MAX_FILE) throw new Error(`${f.name}: máximo 15 MB.`);
      if (!UPLOAD_TYPES.includes(await sniff(f))) throw new Error(`${f.name}: use JPG, PNG ou MP4.`);
    }
    const many = options.length > 1;
    const n = (G.latestVersion(allVersions, post.id, "arte")?.number || 0) + 1;
    // Sufixo único por envio: uma tentativa que falhou no meio nunca bloqueia a próxima
    const run = Date.now().toString(36);
    const done = [];
    const put = async (f, name) => {
      onProgress?.(`Enviando ${done.length + 1}/${total}…`);
      const type = await sniff(f);
      const path = `${slug}/${post.id}/arte-v${n}/${name}-${run}.${TYPES[type]}`;
      const { error } = await sb.storage.from("artes").upload(path, f, { contentType: type, upsert: false });
      if (error) throw error;
      done.push(path);
      return path;
    };
    try {
      const covers = [], rest = [];
      for (const [i, f] of options.entries()) covers.push(await put(f, many ? `opcao-${optLetter(i).toLowerCase()}` : "01"));
      for (const [i, f] of slides.entries()) rest.push(await put(f, String(i + 1 + Math.min(options.length, 1)).padStart(2, "0")));
      const { data: email } = await sb.rpc("auth_email");
      const row = { post_id: post.id, stage: "arte", number: n, asset_paths: many ? rest : [...covers, ...rest], sent, author_email: email };
      if (many) row.cover_options = covers;
      const { error } = await sb.from("versions").insert(row);
      if (error) throw error;
    } catch (e) {
      // Sem versão registrada, os arquivos ficariam órfãos
      if (done.length) await sb.storage.from("artes").remove(done).catch(() => {});
      throw e;
    }
  }

  // Copy (texto da arte) e legenda sobem juntas numa versão e são aprovadas juntas
  async function uploadCopy(sb, { post, allVersions, text, caption, sent }) {
    if (!text.trim()) throw new Error("Texto da arte vazio.");
    const cap = (caption || "").trim();
    if (cap.length > 2200) throw new Error("Legenda passa de 2.200 caracteres (limite do Instagram).");
    const n = (G.latestVersion(allVersions, post.id, "copy")?.number || 0) + 1;
    const { data: email } = await sb.rpc("auth_email");
    const { error } = await sb.from("versions").insert({ post_id: post.id, stage: "copy", number: n, copy_text: text.trim().slice(0, 5000), caption_text: cap || null, sent, author_email: email });
    if (error) throw error;
  }

  // Grupo de botões com uma escolha só. onPick muda na hora; quem salva é quem chama.
  function seg(options, value, onPick, label) {
    const box = el("div", { class: "seg", role: "group", "aria-label": label || null });
    box.append(...options.map(([v, text]) => el("button", { type: "button", "aria-pressed": String(v === value), onclick: (e) => {
      [...box.children].forEach((b) => b.setAttribute("aria-pressed", String(b === e.currentTarget)));
      onPick(v);
    } }, text)));
    return box;
  }

  // ---------- Bloco de envio: texto, legenda e artes num botão só, sem recarregar ----------
  // Devolve as partes separadas para o Kanban distribuir em colunas; o painel empilha.
  // opts: { sb, post, slug, getVersions, showCopy, showArte, prefill, sent: bool | () => bool, sendLabel, onDone }
  function composer(opts) {
    const { sb, post } = opts;
    const stories = post.format === "stories";
    const out = el("p", { class: "msg", role: "status", "aria-live": "polite" });
    const say = (t, kind = "") => { out.className = `msg ${kind}`; out.textContent = t; };

    // Texto e legenda
    const copyTa = el("textarea", { maxlength: "5000", rows: "5", placeholder: stories ? "Texto das telas (opcional)" : "Texto que vai dentro da arte" });
    const capTa = el("textarea", { maxlength: "2200", rows: "5", placeholder: "Legenda do post no Instagram" });
    const base = { text: opts.prefill?.copy_text || "", cap: opts.prefill?.caption_text || "" };
    copyTa.value = base.text; capTa.value = base.cap;
    const capCount = el("span", { class: "kd-count" });
    const paint = () => { capCount.textContent = `${capTa.value.length}/2200`; };
    capTa.addEventListener("input", paint); paint();
    const copyEl = opts.showCopy ? el("div", { class: "cmp-text" },
      el("label", { class: "f" }, el("span", { class: "eyebrow" }, stories ? "Texto das telas" : "Texto da arte"), copyTa),
      stories ? el("p", { class: "msg" }, "Stories não tem legenda: todo texto vai dentro da arte.")
        : el("label", { class: "f" }, el("span", { class: "eyebrow row between" }, "Legenda", capCount), capTa)) : null;

    // Artes: capa (ou arte única) num campo de opções; lâminas em outro, na ordem
    const carousel = post.format === "carrossel";
    const unit = carousel ? "lâmina" : "tela";
    const plural = (n, a, b) => `${n} ${n === 1 ? a : b}`;
    const total = el("p", { class: "cmp-total", role: "status", "aria-live": "polite" });
    function field({ title, help, kind, max, first }) {
      const id = `${post.id}-${kind}`;
      const f = { files: [], err: el("p", { class: "msg err", id: `${id}-err`, role: "alert" }) };
      const list = el("ol", { class: `cmp-thumbs is-${kind}`, "aria-label": title });
      const picker = el("input", { type: "file", multiple: true, accept: "image/png,image/jpeg,video/mp4", class: "sr-only",
        "aria-label": title, "aria-describedby": `${id}-help ${id}-err` });
      const dropText = el("span", {});
      const drop = el("label", { class: "cmp-drop" }, picker, dropText);
      f.fail = (t) => { f.err.textContent = t; if (t) picker.focus({ preventScroll: true }); };
      f.add = async (incoming) => {
        f.fail("");
        for (const file of incoming) {
          if (f.files.length >= max) { f.fail(kind === "opcoes" ? `Cabem até ${carousel ? `${MAX_ARTES} artes` : `${max} opções`}.` : carousel ? `Cabem até ${max} lâminas além da capa (limite do Instagram).` : `Cabem até ${max} telas (limite do Instagram).`); break; }
          if (file.size > MAX_FILE) { f.fail(`${file.name}: passa de 15 MB.`); continue; }
          const real = await sniff(file);
          if (!UPLOAD_TYPES.includes(real)) { f.fail(`${file.name}: use JPG, PNG ou MP4.`); continue; }
          f.files.push({ file, type: real, url: URL.createObjectURL(file) });
        }
        paintAll();
      };
      const move = (i, to) => { if (to < 0 || to >= f.files.length) return; const [x] = f.files.splice(i, 1); f.files.splice(to, 0, x); paintAll(); };
      // Arrastar: mouse na hora, toque depois de segurar (para não brigar com a rolagem)
      const sortable = (li) => li.addEventListener("pointerdown", (e) => {
        if (e.button !== 0 || e.target.closest(".thumb-x")) return;
        const touch = e.pointerType !== "mouse", x0 = e.clientX, y0 = e.clientY;
        let ghost = null, timer = null;
        const r0 = li.getBoundingClientRect();
        const start = () => {
          ghost = li.cloneNode(true); ghost.classList.add("thumb-ghost"); ghost.removeAttribute("tabindex");
          Object.assign(ghost.style, { left: `${r0.left}px`, top: `${r0.top}px`, width: `${r0.width}px` });
          document.body.append(ghost); li.classList.add("is-moving"); document.body.classList.add("is-sorting");
        };
        const stopScroll = (ev) => { if (ghost) ev.preventDefault(); };
        const onMove = (ev) => {
          const dist = Math.hypot(ev.clientX - x0, ev.clientY - y0);
          if (!ghost) { if (touch) { if (dist > 8) end(); return; } if (dist < 5) return; start(); }
          ghost.style.transform = `translate(${ev.clientX - x0}px, ${ev.clientY - y0}px)`;
          const over = [...list.children].find((n) => { if (n === li) return false; const r = n.getBoundingClientRect(); return ev.clientX >= r.left && ev.clientX <= r.right && ev.clientY >= r.top && ev.clientY <= r.bottom; });
          if (!over) return;
          const r = over.getBoundingClientRect(), after = [...list.children].indexOf(over) > [...list.children].indexOf(li);
          // Só troca ao passar da metade, para a thumb não ficar pulando
          if (after ? ev.clientX > r.left + r.width / 2 : ev.clientX < r.left + r.width / 2) {
            after ? over.after(li) : over.before(li);
            [...list.children].forEach((n, k) => { n.querySelector(".tag-out").textContent = String(first + k); });
          }
        };
        const end = (ev) => {
          clearTimeout(timer);
          removeEventListener("pointermove", onMove); removeEventListener("pointerup", end); removeEventListener("pointercancel", end); removeEventListener("touchmove", stopScroll);
          if (!ghost) return;
          ghost.remove(); document.body.classList.remove("is-sorting");
          if (ev?.type !== "pointercancel") f.files = [...list.children].map((n) => n.item);
          paintAll();
        };
        if (touch) timer = setTimeout(start, 250);
        addEventListener("pointermove", onMove); addEventListener("pointerup", end); addEventListener("pointercancel", end); addEventListener("touchmove", stopScroll, { passive: false });
      });
      f.paint = () => {
        list.replaceChildren(...f.files.map((x, i) => {
          const tag = kind === "opcoes" ? optLetter(i) : String(first + i);
          const media = x.type === "video/mp4" ? el("video", { src: x.url, muted: true, preload: "metadata" }) : el("img", { src: x.url, alt: "", draggable: "false" });
          const seq = kind === "sequencia";
          const name = `${seq ? (carousel ? "Lâmina" : "Tela") : "Opção"} ${tag}`;
          const rm = el("button", { type: "button", class: "thumb-x", "aria-label": `Remover ${name.toLowerCase()}`, onclick: () => { URL.revokeObjectURL(x.url); f.files.splice(i, 1); paintAll(); } }, "×");
          const li = el("li", { class: "cmp-thumb", tabindex: seq ? "0" : null, "aria-label": seq ? `${name}. Use as setas do teclado para mudar a ordem.` : name },
            el("span", { class: "tag-out" }, tag), el("div", { class: "thumb-box" }, media, rm));
          li.item = x;
          if (seq) {
            li.addEventListener("keydown", (e) => {
              const to = e.key === "ArrowLeft" ? i - 1 : e.key === "ArrowRight" ? i + 1 : -1;
              if (e.target !== li || to < 0 || to >= f.files.length) return;
              e.preventDefault(); move(i, to); list.children[to].focus();
            });
            sortable(li);
          }
          return li;
        }));
        list.hidden = !f.files.length;
        drop.classList.toggle("has", f.files.length > 0);
        dropText.replaceChildren(el("b", {}, f.files.length ? (kind === "opcoes" ? "Adicionar outra opção" : `Adicionar mais ${unit}s`) : kind === "opcoes" ? (carousel ? "Arraste a capa aqui" : "Arraste a arte aqui") : `Arraste as ${unit}s aqui`),
          f.files.length ? "" : " ou clique para escolher");
      };
      picker.addEventListener("change", () => { f.add([...picker.files]); picker.value = ""; });
      drop.addEventListener("dragover", (e) => { if (e.dataTransfer?.types?.includes("Files")) { e.preventDefault(); drop.classList.add("over"); } });
      drop.addEventListener("dragleave", () => drop.classList.remove("over"));
      drop.addEventListener("drop", (e) => { if (!e.dataTransfer?.files?.length) return; e.preventDefault(); drop.classList.remove("over"); f.add([...e.dataTransfer.files]); });
      f.hint = el("div", { class: "cmp-hint", hidden: true });
      f.el = el("div", { class: "cmp-field" },
        el("div", {}, el("b", { class: "cmp-ft" }, title), el("p", { class: "msg", id: `${id}-help` }, help)),
        list, drop, f.hint, f.err);
      return f;
    }
    // No carrossel o campo da capa aceita até 10 para caber quem soltar tudo ali; o aviso separa e o envio barra acima de 5.
    // Stories é uma sequência de telas: sem capa e sem opções
    const cover = stories ? null : field({ kind: "opcoes", max: carousel ? MAX_ARTES : MAX_OPTIONS, title: carousel ? "Capa" : "Arte", help: "Tem mais de uma versão? Suba todas aqui." });
    const slides = carousel ? field({ kind: "sequencia", max: MAX_ARTES - 1, first: 2, title: "Demais lâminas", help: "Da lâmina 2 em diante, sem a capa. Arraste para mudar a ordem." })
      : stories ? field({ kind: "sequencia", max: MAX_ARTES, first: 1, title: "Telas", help: "Na ordem em que vão ao ar. Arraste para mudar a ordem." }) : null;
    function paintAll() {
      cover?.paint(); slides?.paint();
      const c = cover?.files.length || 0, s = slides?.files.length || 0;
      // Jogou o carrossel inteiro no campo da capa: oferece o conserto num clique
      if (cover) cover.hint.hidden = !(carousel && c > 1 && !s);
      if (cover && !cover.hint.hidden) cover.hint.replaceChildren(el("p", {}, `As ${c} imagens entraram como opções de capa. Se são o carrossel em sequência, separe:`),
        el("button", { type: "button", class: "btn ghost", onclick: () => { slides.files.push(...cover.files.splice(1)); paintAll(); slides.el.querySelector("input").focus({ preventScroll: true }); } }, "Deixar só a 1ª como capa"));
      total.textContent = carousel ? (c && s ? `${c > 1 ? `${c} opções de capa. ` : ""}O carrossel fica com ${s + 1} lâminas.` : "")
        : c > 1 ? `${c} opções. Só uma vai para o cliente.` : "";
    }
    paintAll();
    const arteEl = opts.showArte ? el("div", { class: "cmp-arte" }, cover?.el, slides?.el, total) : null;

    // Envio único: manda só o que mudou
    const btn = el("button", { class: "btn ok", type: "button" }, opts.sendLabel || "Enviar");
    btn.addEventListener("click", async () => {
      const text = copyTa.value.trim(), cap = capTa.value.trim();
      const copyChanged = opts.showCopy && (text !== base.text.trim() || (!stories && cap !== base.cap.trim()));
      const sendCopy = copyChanged && (text || !stories);
      const nC = cover?.files.length || 0, nS = slides?.files.length || 0;
      const sendArte = opts.showArte && (nC > 0 || nS > 0);
      if (sendArte && carousel && !nC) return cover.fail("Falta a capa. Suba pelo menos uma.");
      if (nC > MAX_OPTIONS) return cover.fail(`Cabem até ${MAX_OPTIONS} opções de capa. Remova ${nC - MAX_OPTIONS}.`);
      if (sendArte && carousel && !nS) return slides.fail("Faltam as demais lâminas do carrossel.");
      if (!sendCopy && !sendArte) return say("Nada novo para enviar: escreva o texto ou adicione as artes.", "err");
      const sent = typeof opts.sent === "function" ? opts.sent() : !!opts.sent;
      btn.disabled = true;
      const done = [];
      try {
        if (sendCopy) {
          say("Enviando texto…");
          await uploadCopy(sb, { post, allVersions: opts.getVersions(), text, caption: stories ? "" : cap, sent });
          done.push(stories ? "texto" : "texto e legenda");
        }
        if (sendArte) {
          const raw = (f) => (f?.files || []).map((x) => x.file);
          await uploadArte(sb, { slug: opts.slug, post, allVersions: opts.getVersions(), options: raw(cover), slides: raw(slides), sent,
            onProgress: (t) => say(t.replace("Enviando", "Enviando arte")) });
          for (const f of [cover, slides]) if (f) f.files.splice(0).forEach((x) => URL.revokeObjectURL(x.url));
          paintAll();
          done.push(nC > 1 ? `${nC} opções de ${carousel ? "capa" : "arte"}${nS ? ` e ${plural(nS, "lâmina", "lâminas")}` : ""}` : carousel ? `carrossel de ${nS + 1} lâminas` : nS ? plural(nS, "tela", "telas") : "arte");
        }
        const msgOk = `Enviado ✓ ${done.join(" + ")}${sent ? " · já está com o cliente" : opts.draftNote ?? " · foi para aprovação do Rapha"}`;
        say(msgOk, "okk");
        btn.disabled = false;
        await opts.onDone?.(msgOk, sendCopy && sendArte ? "ambos" : sendCopy ? "copy" : "arte");
      } catch (e) {
        // O que já subiu fica registrado; o resto pode ser reenviado
        say(`${done.length ? `Enviou ${done.join(" + ")}, mas ` : ""}${e.message || e}`, "err");
        btn.disabled = false;
      }
    });
    const actions = el("div", { class: "cmp-actions" }, btn, out);
    return { copyEl, arteEl, actions, say, el: el("div", { class: "cmp" }, copyEl, arteEl, actions) };
  }

  // ---------- Revisão interna (só admin): pedir ajuste em cada parte e enviar o post ao cliente ----------
  // opts: { sb, post, all, urls, team, decisions, onChange(msgOk) }. Com post.story, revisa e envia as duas peças.
  function reviewPanel(opts) {
    const { sb, post, all } = opts;
    const out = el("p", { class: "msg", role: "status", "aria-live": "polite" });
    const say = (t, kind = "") => { out.className = `msg ${kind}`; out.textContent = t; };
    const story = post.story || null;
    const sentMax = (p, stage) => Math.max(0, ...all.filter((v) => v.post_id === p.id && v.stage === stage && v.sent).map((v) => v.number));
    const newest = (p, stage) => all.filter((v) => v.post_id === p.id && v.stage === stage && !v.sent && v.number > sentMax(p, stage))
      .sort((a, b) => b.number - a.number)[0] || null;
    // Peça já agendada ou publicada não entra no envio (o banco também ignora)
    const pieces = [post, story].filter((p) => p && !G.isLocked(p));
    const draftsOf = (p) => [newest(p, "copy"), newest(p, "arte")].filter(Boolean);
    const drafts = pieces.flatMap(draftsOf);
    if (!drafts.length) return null;

    // OK interno sem mandar ao cliente: a copy libera a arte para o DA
    const okBtn = (v) => el("button", { class: "btn ghost", type: "button", onclick: async (e) => {
      e.target.disabled = true;
      const { error } = await sb.rpc("approve_internal", { p_version: v.id });
      if (error) { e.target.disabled = false; return say(error.message, "err"); }
      opts.onChange?.(v.stage === "copy" ? "Copy aprovada internamente ✓ · liberada para a arte" : "Arte aprovada internamente ✓");
    } }, "Aprovar internamente");
    const item = (v) => {
      const own = story && v.post_id === story.id ? story : post;
      const label = `${own === story ? "Stories · " : ""}${v.stage === "copy" ? (own.format === "stories" ? "Texto" : "Texto e legenda") : "Arte"}`;
      const note = el("textarea", { maxlength: "1500", rows: "3", placeholder: `O que ajustar ${v.stage === "copy" ? "no texto/legenda" : "na arte"}?` });
      const ask = el("button", { class: "btn ghost", type: "button" }, `Pedir ajuste ${v.stage === "copy" ? "na copy" : "na arte"}`);
      const form = el("div", { class: "stack-0", hidden: true }, note, el("div", { class: "row" },
        el("button", { class: "btn bad", type: "button", onclick: async (e) => {
          e.target.disabled = true;
          const { error } = await sb.rpc("request_internal_adjust", { p_version: v.id, p_note: note.value });
          e.target.disabled = false;
          error ? say(error.message, "err") : opts.onChange?.(`Ajuste pedido ${v.stage === "copy" ? "na copy" : "na arte"} ✓`);
        } }, "Pedir ajuste"),
        el("button", { class: "btn ghost", type: "button", onclick: () => { form.hidden = true; ask.hidden = false; } }, "Cancelar")));
      ask.addEventListener("click", () => { form.hidden = false; ask.hidden = true; note.focus(); });

      // Mais de uma versão de capa (ou de arte): o Rapha marca qual vai para o cliente. Troca livre até enviar.
      if (v.stage === "arte" && (v.cover_options || []).length > 1) {
        const carousel = post.format === "carrossel";
        const L = optLetter;
        const media = (path) => isVideo(path) ? el("video", { src: opts.urls[path], muted: true, preload: "metadata" }) : el("img", { src: opts.urls[path], alt: "" });
        const zoom = (list, path, cls, label) => isVideo(path) ? el("video", { class: cls, src: opts.urls[path], controls: true, preload: "metadata" })
          : el("button", { type: "button", class: cls, "aria-label": label, onclick: () => G.lightbox(list, list.indexOf(path), opts.urls) }, media(path));
        const O = v.cover_options;
        const sel = O.indexOf(v.cover_choice);
        const choose = async (path) => {
          const { error } = await sb.rpc("choose_cover", { p_version: v.id, p_path: path });
          if (error) return say(error.message, "err");
          await opts.onChange?.(`${carousel ? "Capa" : "Arte"} ${L(O.indexOf(path))} escolhida ✓`);
          document.querySelector(".pick input:checked")?.focus({ preventScroll: true });
        };
        const grid = el("div", { class: "pick-grid" }, O.map((path, i) => el("div", { class: `pick${i === sel ? " on" : ""}` },
          zoom(O, path, "pick-img", `Ampliar ${carousel ? "capa" : "arte"} ${L(i)}`),
          el("label", { class: "pick-bar" }, el("input", { type: "radio", name: `capa-${v.id}`, checked: i === sel, onchange: () => choose(path) }),
            el("b", {}, `${carousel ? "Capa" : "Arte"} ${L(i)}`)))));
        const seq = [v.cover_choice, ...(v.asset_paths || []).slice(sel < 0 ? 0 : 1)];
        const strip = carousel ? el("div", { class: "pick-seq" }, el("b", { class: "cmp-ft" }, "Como o cliente vai ver"),
          el("ol", {}, seq.map((path, i) => el("li", {}, path
            ? zoom(seq.filter(Boolean), path, "thumb-zoom", `Ampliar lâmina ${i + 1}`)
            : el("span", { class: "pick-empty" }, "Capa"), el("span", { class: "tag-out" }, String(i + 1)))))) : null;
        return el("div", { class: "draft" },
          el("div", { class: "msg" }, `${label} v${v.number} · por ${nameOf(opts.team, v.author_email)} · ${when(v.created_at)}`),
          el("fieldset", { class: "pick-set" }, el("legend", { class: "cmp-ft" }, carousel ? "Qual capa vai para o cliente?" : "Qual arte vai para o cliente?"), grid,
            el("p", { class: "msg" }, sel < 0 ? "O cliente só recebe a versão que você marcar." : "Dá para trocar até enviar. As outras ficam guardadas aqui, o cliente não vê.")),
          strip,
          v.review_note ? el("div", { class: "content-box alert" }, el("span", { class: "eyebrow" }, "Ajuste pedido"), v.review_note)
            : el("div", { class: "row" }, sel >= 0 && !v.internal_ok ? okBtn(v) : null, sel >= 0 && v.internal_ok ? el("span", { class: "chip ok-chip" }, "OK interno ✓") : null, ask, form));
      }

      return el("div", { class: "draft" },
        el("div", { class: "msg" }, `${label} v${v.number} · por ${nameOf(opts.team, v.author_email)} · ${when(v.created_at)}`),
        preview(v, opts.urls),
        v.review_note ? el("div", { class: "content-box alert" }, el("span", { class: "eyebrow" }, "Ajuste pedido"), v.review_note)
          : v.internal_ok ? el("div", { class: "row" }, el("span", { class: "chip ok-chip" }, "OK interno ✓"), ask, form)
          : el("div", { class: "row" }, okBtn(v), ask, form));
    };

    // O cliente aprova o post inteiro (arte + legenda): um envio só, sempre completo.
    // Com Stories no card vão as duas peças na mesma aprovação; a que já está em dia com o cliente fica como está.
    const refused = (p) => {
      const v = G.latestVersion(all.filter((x) => x.sent), p.id, "arte");
      const dec = v && (opts.decisions || []).filter((x) => x.post_id === p.id && x.stage === "arte" && x.version_id === v.id).pop();
      return dec?.status === "reprovado";
    };
    const faltaAll = pieces.flatMap((p) => {
      const P = G.readiness(all, p).parts;
      const miss = [...new Set(["copy", "arte"].flatMap((x) => P[x].ajuste ? ["resolver o ajuste interno"] : P[x].falta))];
      if (!miss.length && story && !P.copy.novo && !P.arte.novo && refused(p)) miss.push("nova versão depois do ajuste");
      return miss.map((t) => p === story ? `${t} (Stories)` : t);
    });
    const canSend = !faltaAll.length;
    const both = pieces.length > 1 && pieces.every((p) => draftsOf(p).length);
    const what = both ? "Feed e Stories enviados" : pieces.length === 1 && pieces[0] === story ? "Stories enviado" : "Post enviado";
    const send = el("button", { type: "button", class: canSend ? "btn ok" : "btn ghost", disabled: !canSend },
      both ? "Enviar feed e Stories ao cliente" : what === "Stories enviado" ? "Enviar Stories ao cliente" : "Enviar post ao cliente");
    send.addEventListener("click", async () => {
      send.disabled = true;
      const { error } = await sb.rpc("send_post", { p_post: post.id, p_parts: "post" });
      if (error) { send.disabled = false; return say(error.message, "err"); }
      opts.onChange?.(`${what} ao cliente ✓`);
    });
    const btns = [send];
    const why = faltaAll.length ? `Para enviar falta: ${faltaAll.join(", ")}` : both ? "As duas peças vão na mesma aprovação." : "";
    return el("div", { class: "review" },
      el("div", { class: "eyebrow" }, "Revisão interna"),
      [...drafts].sort((a, b) => ((b.cover_options || []).length > 1) - ((a.cover_options || []).length > 1)).map(item),
      el("div", { class: "cmp-actions" }, ...btns), why ? el("p", { class: "msg" }, why) : null, out);
  }

  // ---------- Envio forçado (só admin): manda ao cliente mesmo com ajuste pedido ----------
  function forceSendPanel(sb, post, onDone) {
    const out = el("p", { class: "msg", role: "status", "aria-live": "polite" });
    const btn = el("button", { class: "btn ok", type: "button" }, "Enviar ao cliente mesmo assim");
    btn.addEventListener("click", async () => {
      const ok = await G.ask({ title: "Enviar ao cliente mesmo assim?",
        text: "Este post está com ajuste pedido. Ele volta para o cliente como está, e o pedido de ajuste fica só no histórico.",
        okLabel: "Enviar ao cliente", danger: true });
      if (!ok) return;
      btn.disabled = true;
      const { error } = await sb.rpc("send_post", { p_post: post.id, p_parts: "post", p_force: true });
      btn.disabled = false;
      if (error) { out.className = "msg err"; out.textContent = error.message; return; }
      onDone?.("Post enviado ao cliente ✓");
    });
    return el("div", { class: "row kd-action-row" }, btn, out);
  }

  // ---------- Tirar da aprovação (só admin): volta o post para a produção ----------
  function recallPanel(sb, post, onDone) {
    const out = el("p", { class: "msg", role: "status", "aria-live": "polite" });
    const note = el("textarea", { maxlength: "1500", rows: "2", placeholder: "Motivo (opcional). Com motivo, o card vai para Ajuste e o time vê o pedido." });
    const open = el("button", { class: "btn ok", type: "button" }, "Tirar da aprovação");
    let part = "tudo";
    const partPick = post.story ? el("div", { class: "fld" }, el("span", { class: "lb" }, "O motivo é sobre qual peça?"),
      seg([["tudo", "As duas"], ["feed", "Feed"], ["stories", "Stories"]], part, (v) => { part = v; })) : null;
    const form = el("div", { class: "stack-0", hidden: true }, note, partPick, el("div", { class: "row" },
      el("button", { class: "btn ok", type: "button", onclick: async (e) => {
        e.target.disabled = true;
        const { error } = await sb.rpc("recall_post", { p_post: post.id, p_note: note.value || null, ...(post.story ? { p_part: part } : {}) });
        e.target.disabled = false;
        if (error) { out.className = "msg err"; out.textContent = error.message; return; }
        onDone?.(note.value.trim() ? "Post voltou para a produção com ajuste ✓" : "Post tirado da aprovação ✓ · voltou para a revisão interna");
      } }, "Confirmar"),
      el("button", { class: "btn ghost", type: "button", onclick: () => { form.hidden = true; open.hidden = false; } }, "Cancelar")));
    open.addEventListener("click", () => { form.hidden = false; open.hidden = true; note.focus(); });
    return el("div", { class: "content-box kd-action" }, el("span", { class: "eyebrow" }, "Com o cliente"),
      el("p", { class: "msg" }, post.story ? "O cliente deixa de ver o feed e o Stories até você enviar de novo." : "O cliente deixa de ver esta versão até você enviar de novo."), open, form, out);
  }

  // ---------- Agendamento (regra validada no banco: só arte aprovada, só admin) ----------
  const pad = (n) => String(n).padStart(2, "0");
  const localInput = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  function schedLabel(p) {
    if (p.publish_status === "publicado") return p.ig_media_id === "simulado" ? "Publicado (simulado)" : "Publicado ✓";
    if (p.publish_status === "publicando") return "Publicando…";
    if (p.publish_status === "erro") return "Erro ao publicar";
    const word = p.publish_status === "manual" ? "Postar à mão" : "Agendado";
    if (!p.scheduled_at) return word;
    const d = new Date(p.scheduled_at);
    return `${word} · ${pad(d.getDate())}/${pad(d.getMonth() + 1)} ${pad(d.getHours())}h${d.getMinutes() ? pad(d.getMinutes()) : ""}`;
  }
  function schedulePanel(sb, p, onDone) {
    const out = el("p", { class: "msg", role: "status" });
    // Publicado ou em publicação: só mostra o resultado, não deixa mexer
    if (p.publish_status === "publicado" || p.publish_status === "publicando") {
      const link = p.ig_permalink && /^https:\/\/(www\.)?instagram\.com\//.test(p.ig_permalink)
        ? el("a", { href: p.ig_permalink, target: "_blank", rel: "noopener" }, "Ver no Instagram") : null;
      const fb = p.fb_post_id && /^[\d_]+$/.test(p.fb_post_id)
        ? el("a", { href: `https://www.facebook.com/${p.fb_post_id}`, target: "_blank", rel: "noopener" }, "Ver no Facebook") : null;
      return el("div", { class: "content-box sched" }, el("span", { class: "eyebrow" }, schedLabel(p)),
        el("div", { class: "row" }, link, fb), p.fb_error ? el("p", { class: "msg err" }, `Facebook: ${p.fb_error}`) : null);
    }
    if (p.publish_status === "erro" && p.publish_error) { out.className = "msg err"; out.textContent = p.publish_error; }
    const base = p.scheduled_at ? new Date(p.scheduled_at) : (() => { const [y, mo, da] = String(p.post_date).split("-").map(Number); return new Date(y, mo - 1, da, 11, 0); })();
    const at = el("input", { type: "datetime-local", value: localInput(base), step: "300", "aria-label": "Data e hora da publicação" });
    const fail = (e) => {
      const m = e?.message || String(e);
      out.className = "msg err";
      out.textContent = /schedule_post|function .* does not exist|PGRST202/.test(m) ? "O agendamento ainda não foi ativado no banco." : m;
    };
    const resume = p.format === "stories" && p.publish_status === "erro" && p.stories_done > 0;
    const save = el("button", { class: "btn ok", type: "button" },
      resume ? `Reagendar a partir da tela ${p.stories_done + 1}` : p.scheduled ? "Reagendar" : "Agendar");
    save.addEventListener("click", async () => {
      const d = new Date(at.value);
      if (!at.value || Number.isNaN(d.getTime())) { out.className = "msg err"; out.textContent = "Escolha data e hora."; return; }
      save.disabled = true;
      const { error } = await sb.rpc("schedule_post", { p_post: p.id, p_at: d.toISOString() });
      save.disabled = false;
      error ? fail(error) : onDone(true);
    });
    // O horário do Stories do card acompanha o feed: quem desagenda é o feed
    const undo = p.scheduled && !p.parent_id ? el("button", { class: "btn ghost", type: "button" }, "Desagendar") : null;
    undo?.addEventListener("click", async () => {
      const { error } = await sb.rpc("schedule_post", { p_post: p.id, p_at: null });
      error ? fail(error) : onDone(false);
    });
    // Facebook: só imagem (estático e carrossel). Padrão: ligado no feed.
    const fbOk = ["estatico", "carrossel"].includes(p.format);
    const fbBox = fbOk ? el("input", { type: "checkbox", checked: p.fb_publish ?? true }) : null;
    fbBox?.addEventListener("change", async () => {
      const { error } = await sb.from("posts").update({ fb_publish: fbBox.checked }).eq("id", p.id);
      if (error) { fbBox.checked = !fbBox.checked; fail(error); return; }
      p.fb_publish = fbBox.checked; out.className = "msg okk";
      out.textContent = fbBox.checked ? "Vai para o Instagram e o Facebook." : "Vai só para o Instagram.";
    });
    return el("div", { class: "content-box sched" },
      el("span", { class: "eyebrow" }, p.scheduled ? schedLabel(p) : "Agendar publicação"),
      at, fbBox ? el("label", { class: "row" }, fbBox, "Publicar também no Facebook")
        : el("p", { class: "msg" }, `${G.FORMATS[p.format] || "Este formato"} sai só no Instagram.`),
      el("div", { class: "row" }, save, undo), out);
  }

  // ---------- Referências do post (links e imagens) ----------
  const REF_TYPES = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" };
  const { isHttp, refHost } = G;

  async function signRefs(sb, refs) {
    const paths = (refs || []).filter((r) => r.t === "img").map((r) => r.path);
    if (!paths.length) return {};
    const { data } = await sb.storage.from("artes").createSignedUrls(paths, 3600);
    return Object.fromEntries((data || []).filter((x) => x.signedUrl).map((x) => [x.path, x.signedUrl]));
  }

  // Editor (painel): adiciona link, sobe imagem, remove. Salva direto no post.
  function refsEditor(sb, { slug, post, onSaved }) {
    let refs = Array.isArray(post.refs) ? post.refs.slice() : [];
    const box = G.el("div", { class: "stack refs-edit" });
    const out = G.el("p", { class: "msg", role: "status" });
    const save = async (next, okText) => {
      const { error } = await sb.from("posts").update({ refs: next }).eq("id", post.id);
      if (error) { out.className = "msg err"; out.textContent = error.message; return false; }
      refs = next; post.refs = next; out.className = "msg okk"; out.textContent = okText; draw(); onSaved?.(next); return true;
    };
    const url = G.el("input", { type: "url", placeholder: "https://…", "aria-label": "Link de referência", maxlength: "500" });
    const label = G.el("input", { type: "text", placeholder: "Nome (opcional)", "aria-label": "Nome do link", maxlength: "80" });
    const addLink = G.el("button", { class: "btn ghost", type: "button" }, "Adicionar link");
    addLink.addEventListener("click", () => {
      const u = url.value.trim();
      if (!isHttp(u)) { out.className = "msg err"; out.textContent = "Cole um link começando com https://"; return; }
      if (refs.length >= 12) { out.className = "msg err"; out.textContent = "Máximo de 12 referências por post."; return; }
      save([...refs, { t: "link", url: u, label: label.value.trim() || undefined }], "Link adicionado.").then((ok) => { if (ok) { url.value = ""; label.value = ""; } });
    });
    const file = G.el("input", { type: "file", accept: "image/png,image/jpeg,image/webp", multiple: true, "aria-label": "Imagens de referência" });
    file.addEventListener("change", async () => {
      const list = [...file.files];
      file.value = "";
      if (refs.length + list.length > 12) { out.className = "msg err"; out.textContent = "Máximo de 12 referências por post."; return; }
      for (const f of list) {
        if (!REF_TYPES[f.type]) { out.className = "msg err"; out.textContent = `${f.name}: use PNG, JPG ou WEBP.`; return; }
        if (f.size > 8 * 1024 * 1024) { out.className = "msg err"; out.textContent = `${f.name}: máximo de 8 MB.`; return; }
      }
      const added = [];
      for (const [i, f] of list.entries()) {
        out.className = "msg"; out.textContent = `Enviando ${i + 1}/${list.length}…`;
        const path = `${slug}/${post.id}/refs/${Date.now()}-${i}.${REF_TYPES[f.type]}`;
        const { error } = await sb.storage.from("artes").upload(path, f, { contentType: f.type, upsert: false });
        if (error) { out.className = "msg err"; out.textContent = error.message; return; }
        added.push({ t: "img", path });
      }
      if (added.length) await save([...refs, ...added], added.length === 1 ? "Imagem adicionada." : `${added.length} imagens adicionadas.`);
    });
    const list = G.el("ul", { class: "refs-list" });
    async function draw() {
      const urls = await signRefs(sb, refs);
      list.replaceChildren(...refs.map((r, i) => G.el("li", {},
        r.t === "img" ? G.el("img", { src: urls[r.path] || "", alt: "" }) : G.el("a", { href: isHttp(r.url) ? r.url : "#", target: "_blank", rel: "noopener noreferrer" }, r.label || refHost(r.url)),
        G.el("button", { class: "btn-del", type: "button", "aria-label": "Remover referência",
          onclick: () => save(refs.filter((_, k) => k !== i), "Referência removida.") }, "Remover"))));
    }
    draw();
    box.append(list,
      G.el("div", { class: "row" }, url, label, addLink),
      G.el("label", { class: "f" }, "Imagens (PNG, JPG ou WEBP, até 8 MB)", file), out);
    return box;
  }

  return { seg, refsView: G.refsView, refsEditor, signRefs, signed, preview, comments, uploadArte, uploadCopy, pathsOf, optLetter, isVideo, composer, reviewPanel, recallPanel, forceSendPanel, nameOf, when, schedulePanel, schedLabel };
})();
