const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const fakeKey = "sk-test-placeholder";
const png = "/cache/My Library/figure.png";
const source = file => fs.readFileSync(path.join(__dirname, "..", file), "utf8");

async function load() {
  const calls = [], notes = [], logs = [], errors = [], removed = [], prefs = {}, timers = new Map();
  const noop = () => {};
  const runtime = {
    login: "Logged in using ChatGPT", loginExit: 0, stdout: "TITLE: 衍射\n### 实验\n**明纹** & <>" , stderr: "diagnostics", exitCode: 0,
    probes: [], alerts: [], confirms: [], allow: true, locale: "en-US",
    arch: "aarch64", realpath: file => file, exists: () => true,
  };
  const paper = {
    id: 1, libraryID: 2, isRegularItem: () => true, isAnnotation: () => false,
    isNote: () => false, isAttachment: () => false, getField: f => f, getCreators: () => [],
  };
  const attachment = { ...paper, id: 2, key: "PDF", parentItem: paper, isRegularItem: () => false,
    isAttachment: () => true, isFileAttachment: () => true, getAnnotations: () => [annotation] };
  const annotation = { ...attachment, id: 3, key: "ANNOT", annotationType: "highlight",
    annotationText: "光学", annotationComment: "", annotationPageLabel: "7", parentItem: attachment,
    isAnnotation: () => true, isAttachment: () => false, saveTx: noop };
  class Note {
    constructor() { this.id = 4 + notes.length; this.parentItem = paper; this.tags = []; }
    isAnnotation() { return false; }
    isNote() { return true; }
    getNote() { return this.html; }
    setNote(html) { this.html = html; }
    addTag(tag) { this.tags.push(tag); }
    hasTag(tag) { return this.tags.includes(tag); }
    async saveTx() { if (!notes.includes(this)) notes.push(this); }
  }
  const Services = {
    appinfo: { get XPCOMABI() { return runtime.arch + "-gcc3"; } },
    dirsvc: { get: which => ({ path: which === "TmpD" ? "/tmp/test" : "/home",
      append(name) { this.path += "/" + name; }, createUnique: noop }) },
    get logins() { throw new Error("Zotero passwords must not be accessed"); },
    prompt: {
      alert: (_win, _title, msg) => runtime.alerts.push(msg),
      confirm: (_win, _title, msg) => { runtime.confirms.push(msg); return runtime.allow; },
    },
  };
  const pipe = text => {
    const chunks = [text.slice(0, 5), text.slice(5)];
    return { readString: async () => chunks.shift() || "" };
  };
  const Subprocess = {
    async call(options) {
      const probe = options.arguments[0] === "login";
      (probe ? runtime.probes : calls).push(options);
      if (runtime.spawn && !probe) return runtime.spawn(options);
      return {
        stdin: { write: async prompt => { options.prompt = prompt; }, close: noop },
        stdout: pipe(probe ? "" : runtime.stdout), stderr: pipe(probe ? runtime.login : runtime.stderr),
        wait: async () => ({ exitCode: probe ? runtime.loginExit : runtime.exitCode }), kill: noop,
      };
    },
  };
  const Zotero = {
    isMac: true, get locale() { return runtime.locale; },
    File: {
      pathToFile(file) {
        return {
          path: file, normalize() { this.path = runtime.realpath(this.path); },
          get parent() { return Zotero.File.pathToFile(path.dirname(this.path)); },
        };
      },
    },
    DataDirectory: { dir: "/data" }, debug: msg => logs.push(msg), Prefs: { get: k => prefs[k] },
    Item: Note, Items: { get: () => annotation, getByLibraryAndKey: () => annotation },
    getMainWindows: () => [], getMainWindow: () => ({ Blob }),
    Reader: { registerEventListener: noop, unregisterEventListener: noop },
    Notifier: { registerObserver: noop, unregisterObserver: noop },
    Libraries: { get: () => ({ libraryType: "user" }) },
    Annotations: { getCacheImagePath: () => png },
    Attachments: { importEmbeddedImage: async () => ({ key: "IMG" }) },
    Utilities: { unescapeHTML: s => s.replace(/&nbsp;/g, " ").replace(/&amp;/g, "&") },
    ProgressWindow: class {
      changeHeadline() {} addDescription(msg) { errors.push(msg); } show() {} startCloseTimer() {}
    },
  };
  const scope = vm.createContext({
    pref: (k, v) => { prefs[k] = v; }, Services, Zotero, Ci: { nsIFile: { DIRECTORY_TYPE: 1 } },
    ChromeUtils: { importESModule: () => ({
      Subprocess, setTimeout: (fn, ms) => { timers.set(fn, ms); return fn; },
      clearTimeout: id => timers.delete(id),
    }) },
    PathUtils: { join: path.join, parent: path.dirname },
    IOUtils: {
      makeDirectory: noop, writeUTF8: async () => {}, exists: async file => runtime.exists(file),
      read: async () => new Uint8Array(5), remove: async dir => removed.push(dir),
    },
  });
  vm.runInContext(source("prefs.js"), scope);
  vm.runInContext(source("bootstrap.js"), scope);
  await scope.startup(JSON.parse(source("manifest.json")));
  const plugin = scope.ClaudeCode;
  return { plugin, prefs, runtime, annotation, paper, attachment, Note, calls, notes, logs, errors, removed, timers };
}

test("macOS resolves the npm launcher for both the ChatGPT login check and GPT", async () => {
  const { plugin, annotation, calls, runtime, errors } = await load();
  const root = "/opt/homebrew/lib/node_modules/@openai/codex";
  const launcher = "/opt/homebrew/bin/codex";
  const native = root + "/node_modules/@openai/codex-darwin-arm64/vendor/aarch64-apple-darwin/bin/codex";
  runtime.realpath = file => file === launcher ? root + "/bin/codex.js" : file;
  runtime.exists = file => [launcher, native].includes(file);
  await plugin.checkLogin({});
  const [probe] = runtime.probes;
  assert.equal(probe.command, native);
  assert.deepEqual([...probe.arguments], ["login", "status"]);
  assert.equal(probe.prompt, undefined);
  assert.equal(probe.environmentAppend, false);
  assert.equal(probe.environment.CODEX_API_KEY, undefined);
  assert.match(runtime.alerts.at(-1), /signed in with ChatGPT/);
  assert.equal(calls.length, 0);
  await plugin.ask([annotation]);
  assert.deepEqual(errors, []);
  assert.equal(calls[0].command, native);
  assert.equal(calls[0].environment.CODEX_API_KEY, undefined);
});

test("Intel npm path, missing binaries and SIGKILL do not trigger a second request", async () => {
  const { plugin, annotation, calls, runtime, prefs, errors, notes } = await load();
  runtime.arch = "x86_64";
  prefs[plugin.PREF + "codexBinary"] = "/tools/node_modules/@openai/codex/bin/codex.js";
  const native = "/tools/node_modules/@openai/codex-darwin-x64/vendor/x86_64-apple-darwin/codex/codex";
  runtime.exists = () => false;
  await plugin.checkLogin({});
  assert.match(runtime.alerts.at(-1), /native executable missing/);
  await plugin.ask([annotation]);
  assert.match(errors[0], /native executable missing/);
  assert.equal(calls.length, 0);
  runtime.exists = file => file === native;
  runtime.exitCode = -9;
  annotation.annotationComment = "@gpt retry manually";
  await plugin.ask([annotation]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, native);
  assert.match(errors[1], /SIGKILL/);
  assert.equal(notes.length, 0);
  assert.equal(annotation.annotationComment, "@gpt retry manually");
});

test("GPT saves the answer, attributes the source and uses CLI auth without API keys", async () => {
  const { plugin, annotation, notes, calls, errors, logs, removed, timers } = await load();
  annotation.annotationComment = "  @GPT 解释衍射";
  await plugin.ask([annotation]);
  assert.deepEqual(errors, []);
  const [call] = calls;
  assert.equal(call.arguments[0], "exec");
  assert.equal(call.arguments.at(-1), "-");
  assert.equal(call.arguments[call.arguments.indexOf("--model") + 1], "gpt-6.3-astra");
  assert.match(call.prompt, /Task: 解释衍射/);
  assert.equal(call.environment.CODEX_API_KEY, undefined);
  assert.equal(call.environmentAppend, false);
  assert.equal(call.environment.OPENAI_API_KEY, undefined);
  assert.equal(call.environment.HOME, "/home");
  assert.equal(call.environment.CODEX_HOME, "/home/.codex");
  assert.equal(call.environment.CODEX_SQLITE_HOME, removed[0]);
  assert.equal(call.workdir, removed[0]);
  assert.ok(call.arguments.includes("--ignore-user-config"));
  assert.ok(call.arguments.includes("--ephemeral"));
  assert.match(call.arguments.join(" "), /requires_openai_auth=true,supports_websockets=false/);
  assert.doesNotMatch(call.arguments.join(" "), /api_key|env_key|base_url|forced_login_method|auth_credentials_store/i);
  assert.equal(call.stderr, "pipe");
  assert.deepEqual(notes[0].tags, ["gpt"]);
  assert.match(notes[0].html, /<h2>衍射<\/h2>.*GPT-6\.3-astra.*annotation=ANNOT.*<strong>明纹<\/strong> &amp; &lt;&gt;/);
  assert.doesNotMatch(JSON.stringify([notes[0].html, logs, call.arguments, call.prompt]), /sk-test-placeholder|diagnostics/);
  assert.doesNotMatch(logs.join(""), /解释衍射/);
  assert.equal(annotation.annotationComment, "  #gpt 解释衍射");
  assert.equal(timers.size, 0);
});

test("missing, API and unknown login modes all stop before exec and leave prompts untouched", async () => {
  const { plugin, annotation, calls, notes, errors, runtime, logs, removed } = await load();
  annotation.annotationComment = "@gpt test";
  for (const [login, code] of [
    ["Not logged in", 1], ["Logged in using an API key - " + fakeKey, 0],
    ["Unknown auth", 0], ["Logged in using ChatGPT", 1],
  ]) {
    runtime.login = login;
    runtime.loginExit = code;
    await plugin.ask([annotation]);
    assert.match(errors.at(-1), /codex login/);
  }
  assert.equal(calls.length, 0);
  assert.equal(removed.length, 4);
  assert.doesNotMatch([...errors, ...logs].join(), /sk-test/);
  runtime.login = "Logged in using ChatGPT";
  runtime.loginExit = 0;
  runtime.stdout = " ";
  await plugin.ask([annotation]);
  assert.match(errors.at(-1), /No answer/);
  assert.equal(calls.length, 1);
  assert.equal(notes.length, 0);
  assert.equal(annotation.annotationComment, "@gpt test");
});

test("Codex errors use only the final diagnostic and never include keys or prompt content", async () => {
  const { plugin, annotation, runtime, errors, logs, notes, calls } = await load();
  annotation.annotationComment = "@gpt private-content";
  runtime.exitCode = 1;
  for (const [detail, category] of [
    ["Quota exceeded. Check your plan and billing details.", "quota"],
    ["You’ve hit your usage limit.", "quota"],
    ["The 'gpt-5.4-mini' model is not supported when using Codex with a ChatGPT account.", "model"],
    ["failed to initialize in-process app-server client: Operation not permitted (os error 1)", "local_access"],
    ["unexpected status 429: credit_balance_exhausted", "quota"],
    ["unexpected status 429 Too Many Requests", "rate_limit"],
    ["unexpected status 401 Unauthorized", "auth"],
    ["The model gpt-6.3-astra does not exist or you do not have access to it.", "model"],
    ["unexpected status 403 Forbidden: Country, region, or territory not supported", "region"],
    ["unexpected status 403 Forbidden: Missing scopes: api.responses.write.", "forbidden"],
    ["unexpected status 403 Forbidden", "forbidden"],
    ["unexpected status 404 Not Found: /v1/responses", "endpoint"],
    ['{"error":{"code":"unsupported_parameter"}}', "request"],
    ["maximum context length", "context"],
    ["unexpected status 503", "server"],
    ["error sending request for url: TLS handshake failed", "tls"],
    ["stream disconnected before completion", "network"],
    ["unexpected argument --bad", "cli"],
    ["unrecognized failure", "unknown"],
  ]) {
    runtime.stderr = "user\nERROR: 401 private-content\nwarning: Model metadata not found.\nERROR: " +
      detail + " " + fakeKey + " private-content";
    await plugin.ask([annotation]);
    assert.ok(logs.at(-2).endsWith("Codex exit code 1 (" + category + ")"), detail);
  }
  assert.equal(calls.length, errors.length);
  assert.equal(notes.length, 0);
  assert.equal(annotation.annotationComment, "@gpt private-content");
  assert.doesNotMatch([...errors, ...logs].join(), /sk-test|private-content|unrecognized failure/);
});

test("the connection test requires consent, sends a fixed prompt and never writes notes", async () => {
  const { plugin, runtime, calls, logs, notes, prefs, timers } = await load();
  runtime.locale = "zh-CN";
  prefs[plugin.PREF + "gptModel"] = "gpt-example";
  runtime.allow = false;
  await plugin.testGPT({});
  assert.equal(calls.length, 0);
  assert.match(runtime.confirms[0], /gpt-example.*ChatGPT.*Codex 用量/s);
  runtime.allow = true;
  await Promise.all([plugin.testGPT({}), plugin.testGPT({})]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].prompt, "Reply with exactly OK.");
  assert.ok(calls[0].arguments.includes("gpt-example"));
  assert.ok(!calls[0].arguments.includes("--image"));
  assert.equal(calls[0].environment.CODEX_API_KEY, undefined);
  assert.match(runtime.alerts.at(-1), /连接成功/);
  runtime.exitCode = 1;
  runtime.stderr = "ERROR: Quota exceeded. Check your plan and billing details. " + fakeKey;
  await plugin.testGPT({});
  assert.match(runtime.alerts.at(-1), /Codex 用量已达上限/);
  assert.doesNotMatch([...runtime.alerts, ...runtime.confirms, ...logs].join(), /sk-test|衍射|diagnostics/);
  assert.equal(calls.length, 2);
  assert.equal(notes.length, 0);
  assert.equal(timers.size, 0);
});

test("the shortcut and unmarked selections default to GPT, with no Claude fallback", async () => {
  const { plugin, attachment, calls, notes, errors, runtime } = await load();
  runtime.login = "Not logged in";
  const reader = { _item: attachment, _internalReader: { _state: { selectedAnnotationIDs: ["ANNOT"] } } };
  await plugin.askReaderSelection(reader);
  assert.match(errors[0], /codex login/);
  runtime.login = "Logged in using ChatGPT";
  assert.equal(calls.length, 0);
  await plugin.askReaderSelection(reader);
  await plugin.ask([attachment], { text: "selected" });
  assert.deepEqual(calls.map(c => c.arguments[0]), ["exec", "exec"]);
  assert.deepEqual(notes.map(note => note.tags), [["gpt"], ["gpt"]]);
});

test("the optional Claude shortcut and @claude keep their model, tools and image directory", async () => {
  const { plugin, annotation, calls, notes, prefs } = await load();
  annotation.annotationType = "image";
  prefs[plugin.PREF + "defaultProvider"] = "claude";
  await plugin.askReaderSelection({ _item: annotation.parentItem, _internalReader: { _state: { selectedAnnotationIDs: ["ANNOT"] } } });
  prefs[plugin.PREF + "defaultProvider"] = "gpt";
  annotation.annotationComment = "@claude explain";
  await plugin.ask([annotation]);
  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.equal(call.arguments[0], "-p");
    assert.ok(call.arguments.includes("Read,Grep,Glob"));
    assert.ok(call.arguments.includes(prefs[plugin.PREF + "model"]));
    assert.ok(call.arguments.includes(path.dirname(png)));
    assert.equal(call.environment.CODEX_API_KEY, null);
  }
  assert.deepEqual(notes[0].tags, ["claude"]);
  assert.equal(annotation.annotationComment, "#claude explain");
});

test("GPT gets image files and custom model, no Read tool or filename in the prompt", async () => {
  const { plugin, prefs, annotation, calls, notes } = await load();
  prefs[plugin.PREF + "gptModel"] = "gpt-example";
  prefs[plugin.PREF + "codexBinary"] = "/custom/codex";
  annotation.annotationType = "ink";
  await plugin.ask([annotation], { provider: "gpt" });
  const [call] = calls;
  assert.equal(call.command, "/custom/codex");
  assert.ok(call.arguments.includes("gpt-example"));
  assert.equal(call.arguments[call.arguments.indexOf("--image") + 1], png);
  assert.doesNotMatch(call.prompt, /Read tool|figure\.png/);
  assert.match(notes[0].html, /data-attachment-key="IMG"/);
});

test("child note retains markup, and generated answers cannot trigger another call", async () => {
  const { plugin, Note, notes, calls, paper } = await load();
  const note = new Note();
  note.setNote("<div><p><strong>@gpt</strong>&nbsp;A &amp; B</p></div>");
  await plugin.ask([note]);
  assert.match(calls[0].prompt, /Task: A & B/);
  assert.equal(notes[0].parentID, paper.id);
  assert.equal(note.html, "<div><p><strong>#gpt</strong>&nbsp;A &amp; B</p></div>");
  notes[0].setNote("<p>@claude this is an example</p>");
  assert.equal(plugin.triggerFor(notes[0]), null);
});

test("debounce and in-flight edits never mark a later request as answered", async () => {
  const { plugin, annotation, calls, timers } = await load();
  annotation.annotationComment = "@claude first";
  plugin.observer.notify("modify", "item", [3]);
  annotation.annotationComment = "@gpt second";
  plugin.observer.notify("modify", "item", [3]);
  assert.equal(timers.size, 1);
  const [timer] = timers.keys();
  timers.delete(timer);
  timer();
  const duplicate = plugin.ask([annotation]);
  annotation.annotationComment = "@claude third";
  await duplicate;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].arguments[0], "exec");
  assert.equal(annotation.annotationComment, "@claude third");
});

test("menus, selection popup and configured shortcut route independently", async () => {
  const { plugin, prefs, attachment, calls, errors } = await load();
  const ids = {};
  const element = () => ({
    style: {}, children: [], setAttribute(k, v) { this[k] = v; },
    addEventListener(k, fn) { this[k] = fn; },
    appendChild(el) { if (el.id) ids[el.id] = el; this.children.push(el); },
    remove() { delete ids[this.id]; },
  });
  ids["menu_ToolsPopup"] = element();
  ids["zotero-itemmenu"] = element();
  const doc = { getElementById: id => ids[id], createXULElement: element, createElement: element };
  const win = { document: doc, addEventListener() {}, removeEventListener() {},
    ZoteroPane: { getSelectedItems: () => [attachment] } };
  plugin.addToWindow(win);
  plugin.addToWindow(win);
  assert.equal(ids["zotero-itemmenu"].children.length, 2);
  assert.equal(ids["silent-notes-key"], undefined);
  assert.ok(ids["silent-notes-login"]);
  assert.ok(ids["silent-notes-test"]);
  await ids["gpt-code-item-menu"].command();
  const reader = { _item: attachment };
  const entries = [];
  plugin.readerAnnotationMenu({ reader, params: { ids: ["ANNOT"] }, append: item => entries.push(item) });
  assert.deepEqual(entries.map(e => e.label), ["Ask GPT", "Ask Claude Code"]);
  entries[1].onCommand();
  await new Promise(resolve => setImmediate(resolve));
  let row;
  plugin.readerSelectionPopup({ reader, doc, params: { annotation: { text: "chosen text" } }, append: r => { row = r; } });
  await row.children.find(btn => btn.textContent === "Ask GPT").click();
  assert.match(calls[2].prompt, /\[selection\] chosen text/);
  await plugin.askLibrarySelection(win);
  assert.deepEqual(errors, []);
  assert.deepEqual(calls.map(c => c.arguments[0]), ["exec", "-p", "exec", "exec"]);
  plugin.removeFromWindow(win);
  assert.equal(ids["silent-notes-login"], undefined);
  assert.equal(ids["silent-notes-key"], undefined);
  assert.equal(ids["silent-notes-test"], undefined);
  assert.equal(ids["gpt-code-item-menu"], undefined);
});

test("a conflicting menu choice cannot forward an explicit trigger", async () => {
  const { plugin, annotation, calls, errors } = await load();
  annotation.annotationComment = "@gpt 解释";
  await plugin.ask([annotation], { provider: "claude" });
  assert.equal(calls.length, 0);
  assert.match(errors[0], /different model/);
});

test("real Codex CLI with a mock login sends a synthetic image to loopback without credentials", {
  skip: !process.env.SILENT_NOTES_TEST_CODEX,
}, async t => {
  const { spawn } = require("node:child_process");
  const http = require("node:http");
  const os = require("node:os");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "silent-notes-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const img = path.join(dir, "test image.png");
  fs.writeFileSync(img, "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
  const requests = [];
  let failure;
  const server = http.createServer(async (req, res) => {
    let body = "";
    req.setEncoding("utf8");
    for await (const chunk of req) body += chunk;
    requests.push({ url: req.url, key: req.headers.authorization, body: JSON.parse(body) });
    if (failure) {
      res.writeHead(failure.status, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: failure.message, type: failure.code, code: failure.code } }));
      return;
    }
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    const item = { id: "msg_1", type: "message", role: "assistant", status: "completed",
      content: [{ type: "output_text", text: "TITLE: 测试\n### 结果\n文字正常", annotations: [] }] };
    const response = { id: "resp_1", status: "completed", output: [item] };
    for (const event of [
      { type: "response.created", response: { id: response.id, status: "in_progress", output: [] } },
      { type: "response.output_item.done", output_index: 0, item },
      { type: "response.completed", response },
    ]) res.write("event: " + event.type + "\ndata: " + JSON.stringify(event) + "\n\n");
    res.end();
  });
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const { plugin, annotation, notes, errors, prefs, runtime } = await load();
  prefs[plugin.PREF + "codexBinary"] = process.env.SILENT_NOTES_TEST_CODEX;
  runtime.arch = process.arch === "arm64" ? "aarch64" : "x86_64";
  runtime.exists = fs.existsSync;
  runtime.realpath = fs.realpathSync;
  plugin.annotationImage = async () => img;
  runtime.spawn = options => {
    const local = "http://127.0.0.1:" + server.address().port + "/v1";
    const args = options.arguments.map(arg => arg
      .replace('name="OpenAI",', 'name="OpenAI",base_url="' + local + '",')
      .replace(/^(log_dir|sqlite_home)=.*/, (_, key) => key + "=" + JSON.stringify(dir)));
    assert.ok(args.some(arg => arg.includes(local)));
    const env = { ...options.environment, HOME: dir, CODEX_HOME: dir, CODEX_SQLITE_HOME: dir };
    // Gecko uses an extra inherited fd 3 to detect process exit. The Node
    // launcher closes it at execve, well before a response is available.
    const child = spawn(options.command, args, {
      cwd: dir, env, timeout: 20000, stdio: ["pipe", "pipe", "pipe", "pipe"],
    });
    child.stdio[3].on("end", () => {
      if (args[0] === "exec" && !requests.length && child.exitCode === null) child.kill("SIGKILL");
    }).resume();
    const exit = new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code, sig) => resolve({ exitCode: sig === "SIGKILL" ? -9 : code }));
    });
    function pipe(stream) {
      const reader = stream.setEncoding("utf8")[Symbol.asyncIterator]();
      return { readString: async () => (await reader.next()).value || "" };
    }
    return {
      stdin: { write: prompt => child.stdin.write(prompt), close: () => child.stdin.end() },
      stderr: pipe(child.stderr), stdout: pipe(child.stdout),
      wait: () => exit, kill: () => child.kill(),
    };
  };
  assert.equal(requests.length, 0);
  annotation.annotationComment = "@gpt 测试文字";
  annotation.annotationType = "image";
  await plugin.ask([annotation]);
  assert.deepEqual(errors, []);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, "/v1/responses");
  assert.equal(requests[0].key, undefined);
  assert.equal(requests[0].body.model, "gpt-6.3-astra");
  assert.match(JSON.stringify(requests[0].body.input), /测试文字/);
  assert.match(JSON.stringify(requests[0].body.input), /input_image/);
  assert.equal(requests[0].body.store, false);
  assert.match(notes[0].html, /<h2>测试<\/h2>.*文字正常/);
  assert.doesNotMatch(notes[0].html, /OpenAI Codex|session id/);
  assert.equal(annotation.annotationComment, "#gpt 测试文字");
  failure = { status: 429, code: "insufficient_quota", message: "You exceeded your current quota, please check your plan and billing details." };
  await plugin.testGPT({});
  assert.match(runtime.alerts.at(-1), /usage limit reached/);
  assert.match(JSON.stringify(requests.at(-1).body.input), /Reply with exactly OK/);
  assert.doesNotMatch(JSON.stringify(requests.at(-1).body.input), /input_image|测试文字/);
  failure = { status: 404, code: "model_not_found", message: "The model gpt-6.3-astra does not exist or you do not have access to it." };
  await plugin.testGPT({});
  assert.match(runtime.alerts.at(-1), /Model unavailable/);
  assert.equal(requests.length, 3, "one request per action, no retries");
  assert.equal(notes.length, 1);
});

test("GPT only requests priority service when fast mode is enabled", async () => {
  const { plugin, calls, prefs } = await load();
  await plugin.runGPT("test", [], "demo");
  assert.ok(!calls[0].arguments.includes("fast_mode"));
  assert.ok(!calls[0].arguments.some(arg => arg.startsWith("service_tier=")));
  prefs[plugin.PREF + "gptFastMode"] = true;
  await plugin.runGPT("test", [], "demo");
  const args = [...calls[1].arguments];
  const start = args.indexOf("fast_mode") - 1;
  assert.deepEqual(args.slice(start, start + 4),
    ["--enable", "fast_mode", "-c", 'service_tier="priority"']);
});
