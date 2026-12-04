import type { VaultKind } from "@houseview/protocol";
import type { InputLinkParams, ViewLinkParams } from "./links.js";

/** Escapes text for HTML element content and double-quoted attributes. */
export function esc(s: string): string {
	return s
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
}

const KIND_LABEL: Record<VaultKind, string> = {
	connector_key: "连接器 key",
	oauth_token: "OAuth token",
	login: "网站账号",
	note: "备注",
};

function shell(title: string, body: string): string {
	return `<!doctype html>
<html lang="zh">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>${esc(title)}</title>
<link rel="stylesheet" href="/app.css">
<script src="/app.js" defer></script>
</head>
<body>
<main>
${body}
</main>
</body>
</html>
`;
}

export function inputPage(p: InputLinkParams, replacing: boolean): string {
	const secretField =
		p.kind === "note"
			? `<label>正文<textarea name="secret" rows="8" required></textarea></label>`
			: `<label>${p.kind === "login" ? "密码" : p.kind === "oauth_token" ? "Token" : "Key"}
<span class="row"><input name="secret" type="password" autocomplete="new-password" spellcheck="false" required>
<button type="button" id="show">显示</button></span></label>`;
	const login =
		p.kind === "login"
			? `<label>网址<input name="url" type="url" value="${esc(p.url ?? "")}" autocomplete="off"></label>
<label>用户名<input name="username" autocomplete="off" spellcheck="false"${replacing ? ` placeholder="留空则保留原来的用户名"` : ""}></label>`
			: "";
	const gen =
		p.kind === "login"
			? `<fieldset class="gen"><legend>生成强密码</legend>
<label class="inline">长度<input id="gen-len" type="number" min="12" max="64" value="24"></label>
<label class="inline"><input id="gen-lower" type="checkbox" checked>小写</label>
<label class="inline"><input id="gen-upper" type="checkbox" checked>大写</label>
<label class="inline"><input id="gen-digit" type="checkbox" checked>数字</label>
<label class="inline"><input id="gen-symbol" type="checkbox" checked>符号</label>
<button type="button" id="gen">生成并填入</button>
</fieldset>`
			: "";
	const grant =
		p.for_connector !== undefined
			? `<label class="inline grant"><input name="grant" type="checkbox">允许 ${esc(p.for_connector)} 使用这个条目</label>`
			: "";
	// Replacing or granting re-asks the passphrase (decision 5, amended 2026-12-04).
	const pass =
		replacing || p.for_connector !== undefined
			? `<label>Vault 口令${replacing ? "" : "（勾选授权时需要）"}<input name="passphrase" type="password" autocomplete="current-password"${replacing ? " required" : ""}></label>`
			: "";
	return shell(
		"Houseview Vault",
		`<h1>保存到 Vault：<code>${esc(p.name)}</code></h1>
<p class="meta">类型：${KIND_LABEL[p.kind]}</p>
${replacing ? `<p class="warn">这个条目已经存在，保存会替换原来的密文。</p>` : ""}
<form id="f" data-mode="input" method="post" autocomplete="off">
${login}
${secretField}
${gen}
${grant}
${pass}
<button type="submit">保存</button>
</form>
<p id="msg" role="status"></p>
<p class="foot">内容直接存进本机的加密 Vault，不经过对话。这个链接只能提交一次，几分钟后失效。</p>`,
	);
}

export function viewPage(p: ViewLinkParams): string {
	return shell(
		"Houseview Vault",
		`<h1>查看 Vault 条目：<code>${esc(p.name)}</code></h1>
<form id="f" data-mode="view" method="post" autocomplete="off">
<label>先输入 Vault 口令<input name="passphrase" type="password" autocomplete="current-password" required></label>
<button type="submit">显示</button>
</form>
<section id="out" hidden>
<p>网址：<code id="out-url"></code></p>
<p>用户名：<code id="out-user"></code></p>
<p>密文：<code id="out-secret"></code></p>
<p><button type="button" id="copy">复制密文</button></p>
<p class="foot">30 秒后自动隐藏。复制后 30 秒会尝试清空剪贴板（浏览器不一定允许，尽力而为）。</p>
</section>
<p id="msg" role="status"></p>`,
	);
}

export function messagePage(title: string, text: string): string {
	return shell(title, `<h1>${esc(title)}</h1><p>${esc(text)}</p>`);
}

export const APP_CSS = `:root{color-scheme:light dark;--fg:#1d1d1f;--bg:#fafafa;--muted:#666;--warn:#a15c00;--line:#ccc}
@media (prefers-color-scheme:dark){:root{--fg:#eee;--bg:#161618;--muted:#aaa;--warn:#f0b050;--line:#444}}
body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.5 system-ui,sans-serif}
main{max-width:34rem;margin:2rem auto;padding:0 16px}
h1{font-size:1.25rem}
label{display:block;margin:.75rem 0}
label.inline{display:inline-block;margin:.25rem .75rem .25rem 0}
input:not([type=checkbox]),textarea{display:block;width:100%;box-sizing:border-box;padding:.5rem;font:inherit;margin-top:.25rem}
.row{display:flex;gap:.5rem}.row input{flex:1}
fieldset{border:1px solid var(--line);margin:1rem 0}
button{font:inherit;padding:.4rem .9rem;cursor:pointer}
.warn{color:var(--warn)}.meta,.foot{color:var(--muted);font-size:.9rem}
code{word-break:break-all}
#msg{min-height:1.5em}
`;

/**
 * The only script. Posts with fetch() (CORS mode), so browsers send the real
 * Origin even under Referrer-Policy: no-referrer — a plain form post would
 * send `Origin: null`, which the server refuses.
 */
export const APP_JS = `"use strict";
(function () {
  var form = document.getElementById("f");
  if (!form) return;
  var msg = document.getElementById("msg");
  function say(t) { msg.textContent = t; }
  function post(path, body) {
    return fetch(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      credentials: "omit",
      cache: "no-store",
      referrerPolicy: "same-origin",
    });
  }
  function errorOf(r) {
    return r.json().then(function (j) { return j.error || ("出错了（" + r.status + "）"); },
      function () { return "出错了（" + r.status + "）"; });
  }

  // Strong password: rejection sampling over crypto.getRandomValues, no modulo bias.
  function generate(len, sets) {
    var chars = sets.join("");
    if (!chars) return "";
    var limit = Math.floor(4294967296 / chars.length) * chars.length;
    var out = [];
    var buf = new Uint32Array(1);
    while (out.length < len) {
      crypto.getRandomValues(buf);
      if (buf[0] < limit) out.push(chars[buf[0] % chars.length]);
    }
    // Make sure every chosen set appears at least once.
    for (var i = 0; i < sets.length; i++) {
      var s = sets[i], ok = false;
      for (var j = 0; j < out.length; j++) if (s.indexOf(out[j]) >= 0) { ok = true; break; }
      if (!ok) return generate(len, sets);
    }
    return out.join("");
  }

  var secret = form.elements.namedItem("secret");
  var show = document.getElementById("show");
  if (show && secret) show.addEventListener("click", function () {
    secret.type = secret.type === "password" ? "text" : "password";
    show.textContent = secret.type === "password" ? "显示" : "隐藏";
  });
  var gen = document.getElementById("gen");
  if (gen) gen.addEventListener("click", function () {
    var sets = [];
    if (document.getElementById("gen-lower").checked) sets.push("abcdefghijkmnopqrstuvwxyz");
    if (document.getElementById("gen-upper").checked) sets.push("ABCDEFGHJKLMNPQRSTUVWXYZ");
    if (document.getElementById("gen-digit").checked) sets.push("23456789");
    if (document.getElementById("gen-symbol").checked) sets.push("!#$%&*+-=?@^_~");
    var len = Math.min(64, Math.max(12, Number(document.getElementById("gen-len").value) || 24));
    if (!sets.length) { say("至少选一类字符"); return; }
    secret.value = generate(len, sets);
    say("已生成 " + len + " 位密码，点“保存”存进 Vault");
  });

  form.addEventListener("submit", function (ev) {
    ev.preventDefault();
    var mode = form.getAttribute("data-mode");
    var path = location.pathname;
    if (mode === "input") {
      var body = { secret: secret.value };
      ["url", "username"].forEach(function (k) {
        var el = form.elements.namedItem(k);
        if (el && el.value) body[k] = el.value;
      });
      var g = form.elements.namedItem("grant");
      if (g && g.checked) body.grant = true;
      var pw = form.elements.namedItem("passphrase");
      if (pw && pw.value) { body.passphrase = pw.value; pw.value = ""; }
      say("保存中…");
      post(path, body).then(function (r) {
        body = null;
        if (r.ok) { form.reset(); form.hidden = true; say("已保存。可以关掉这个页面了。"); }
        else errorOf(r).then(say);
      }, function () { say("连不上 Houseview"); });
    } else {
      var pw = form.elements.namedItem("passphrase");
      var pass = pw.value;
      pw.value = "";
      say("验证中…");
      post(path, { passphrase: pass }).then(function (r) {
        pass = "";
        if (!r.ok) { errorOf(r).then(say); return; }
        return r.json().then(function (j) { reveal(path, j); });
      }, function () { say("连不上 Houseview"); });
    }
  });

  function reveal(path, j) {
    var out = document.getElementById("out");
    var s = document.getElementById("out-secret");
    document.getElementById("out-url").textContent = j.url || "—";
    document.getElementById("out-user").textContent = j.username || "—";
    s.textContent = j.secret;
    var secretText = j.secret;
    j.secret = "";
    form.hidden = true;
    out.hidden = false;
    say("");
    var copy = document.getElementById("copy");
    var copyToken = j.copy_token;
    copy.addEventListener("click", function () {
      if (!secretText) return;
      navigator.clipboard.writeText(secretText).then(function () {
        say("已复制，30 秒后尝试清空剪贴板");
        if (copyToken) { post(path + "/copy", { copy_token: copyToken }); copyToken = ""; }
        setTimeout(function () { navigator.clipboard.writeText("").catch(function () {}); }, 30000);
      }, function () { say("浏览器不允许复制，请手动选中"); });
    });
    setTimeout(function () {
      s.textContent = "";
      secretText = "";
      out.hidden = true;
      say("已隐藏。要再看请回到对话里重新要一个链接。");
    }, (j.hide_after_s || 30) * 1000);
  }
})();
`;
