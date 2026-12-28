/* Silent Notes — Zotero 7+ bootstrap plugin */
var ClaudeCode;
var { setTimeout, clearTimeout } = ChromeUtils.importESModule("resource://gre/modules/Timer.sys.mjs");

function install() {}
function uninstall() {}

async function startup({ id, version, rootURI }) {
  ClaudeCode = {
    id, version, rootURI,
    PREF: "extensions.claude-code.",
    busy: new Set(),
    providers: { gpt: "GPT", claude: "Claude Code" },

    pref(k) { return Zotero.Prefs.get(this.PREF + k, true); },
    local(en, zh) { return Zotero.locale?.startsWith("zh") ? zh : en; },

    // Also appended to <Zotero data dir>/claude-code/claude-code.log
    log(msg) {
      Zotero.debug("[claude-code] " + msg);
      let file = PathUtils.join(Zotero.DataDirectory.dir, "claude-code", "claude-code.log");
      IOUtils.writeUTF8(file, `${new Date().toISOString()} ${msg}\n`, { mode: "appendOrCreate" }).catch(e => Zotero.debug("[claude-code] log write failed: " + e));
    },

    async checkLogin(window) {
      let title = this.local("Silent Notes – Codex login", "Silent Notes – Codex 登录状态");
      try {
        await this.runCodex();
        this.log("Codex ChatGPT login check passed");
        Services.prompt.alert(window, title, this.local(
          "Codex CLI is signed in with ChatGPT. Model access has not been tested.",
          "Codex CLI 已通过 ChatGPT 登录。此检查未调用模型。"));
      } catch (e) {
        this.log("Codex ChatGPT login check failed");
        Services.prompt.alert(window, title, e.message);
      }
    },

    async testGPT(window) {
      let title = this.local("Silent Notes – Test GPT connection", "Silent Notes – 测试 GPT 连接");
      if (this.busy.has("testGPT")) return;
      this.busy.add("testGPT");
      try {
        let model = String(this.pref("gptModel") || "").trim();
        if (!model) throw new Error("Set " + this.PREF + "gptModel in Config Editor.");
        let message = this.local(
          "Send a test prompt asking for OK through your current Codex ChatGPT login? This uses Codex usage allowance. No Zotero content will be sent or saved.",
          "使用本机 Codex CLI 的 ChatGPT 登录发送一次要求回复 OK 的测试？将使用 Codex 用量，不发送文献、批注或笔记，也不会创建笔记。");
        if (!Services.prompt.confirm(window, title, model + "\n\n" + message)) return;
        await this.runGPT("Reply with exactly OK.", [], model, 60000);
        this.log("GPT connection test passed");
        Services.prompt.alert(window, title, this.local("GPT responded successfully.", "连接成功，已收到 GPT 回复。"));
      } catch (e) {
        this.log("GPT connection test failed");
        Services.prompt.alert(window, title, e.message);
      } finally {
        this.busy.delete("testGPT");
      }
    },

    async findBinary(provider) {
      let gpt = provider === "gpt";
      let pref = gpt ? "codexBinary" : "binary";
      let custom = this.pref(pref);
      if (custom) return custom;
      let name = gpt ? "codex" : "claude";
      let home = Services.dirsvc.get("Home", Ci.nsIFile).path;
      let paths = [
        PathUtils.join(home, ".local", "bin", name),
        "/opt/homebrew/bin/" + name,
        "/usr/local/bin/" + name,
      ];
      if (!gpt) paths.splice(1, 0, PathUtils.join(home, ".claude", "local", "claude"));
      for (let p of paths) {
        if (await IOUtils.exists(p)) return p;
      }
      throw new Error(name + " not found. Set " + this.PREF + pref + " in Config Editor.");
    },

    // On macOS, Gecko monitors an inherited pipe on fd 3. Node's process.execve
    // closes that pipe before the new program exits, so Gecko sends SIGKILL.
    // Resolve only the official npm launcher, keeping custom binaries intact.
    async codexExecutable() {
      let bin = await this.findBinary("gpt");
      if (!Zotero.isMac) return bin;
      let file = Zotero.File.pathToFile(bin);
      file.normalize();
      if (!file.path.endsWith("/@openai/codex/bin/codex.js")) return bin;

      let root = file.parent.parent.path;
      let arch = Services.appinfo.XPCOMABI.split("-")[0];
      let targets = [["arm64", "aarch64"], ["x64", "x86_64"]];
      if (arch === "x86_64") targets.reverse();
      for (let [cpu, triple] of targets) {
        let pkg = "codex-darwin-" + cpu;
        for (let dir of [
          PathUtils.join(root, "node_modules", "@openai", pkg),
          PathUtils.join(PathUtils.parent(root), pkg),
          root,
        ]) {
          let vendor = PathUtils.join(dir, "vendor", triple + "-apple-darwin");
          for (let subdir of ["bin", "codex"]) {
            let native = PathUtils.join(vendor, subdir, "codex");
            if (await IOUtils.exists(native)) return native;
          }
        }
      }
      throw new Error("Codex native executable missing. Reinstall Codex CLI or set " + this.PREF + "codexBinary to the native binary.");
    },

    // Codex may replace HTTP errors with plain text. Only expose fixed
    // messages and category names, never the prompt, key or response body.
    codexError(exitCode, stderr) {
      let fail = (category, en, zh) => {
        this.log("Codex exit code " + exitCode + " (" + category + ")");
        return new Error(this.local(en, zh));
      };
      if (exitCode === -9) return fail("sigkill",
        "Codex was terminated (SIGKILL). Check the native executable in " + this.PREF + "codexBinary.",
        "Codex 进程被终止 (SIGKILL)。请检查 " + this.PREF + "codexBinary 指向的原生程序。");
      let lines = stderr.split(/\r?\n/);
      let err = lines.filter(line => /^error:/i.test(line)).pop() || lines.pop() || "";
      if (/operation not permitted|permission denied|os error (?:1|13)\)/i.test(err)) return fail("local_access",
        "Codex cannot start. Check access to the Codex home and temporary directory.",
        "Codex 无法启动。请检查 Codex 主目录和临时目录的访问权限。");
      if (/\b401\b|not logged in|sign in again|refresh token|invalid authentication/i.test(err)) return fail("auth",
        "Run codex login in Terminal and sign in with ChatGPT.", "请在终端运行 codex login，使用 ChatGPT 重新登录。");
      if (/usage[ _]limit|quota exceeded|insufficient_quota|out of credits|spend[ _]limit|credit[ _]balance[ _]exhausted|\b402\b/i.test(err)) return fail("quota",
        "Codex usage limit reached. Check your usage and reset time.", "Codex 用量已达上限。请查看账户用量及重置时间。");
      if (/model_not_found|does not have access to model|model .*(?:does not exist|not supported|not available)|do not have access to (?:this|the) model/i.test(err)) return fail("model",
        "Model unavailable for this Codex account. Check " + this.PREF + "gptModel.",
        "当前 Codex 账户不支持此模型。请检查 " + this.PREF + "gptModel。");
      if (/unsupported_country|country, region, or territory not supported/i.test(err)) return fail("region",
        "Codex is unavailable in the reported region.", "Codex 返回当前地区不受支持，请核对服务可用范围。");
      if (/\b403\b|forbidden|insufficient permissions|missing scopes/i.test(err)) return fail("forbidden",
        "Codex access denied. Check your ChatGPT account and workspace permissions.", "Codex 拒绝访问，请检查 ChatGPT 账户和工作区权限。");
      if (/\b429\b|rate.limit|too many requests/i.test(err)) return fail("rate_limit",
        "Codex rate limit reached. Wait before retrying.", "请求触发 Codex 限流。请稍后再试。");
      if (/\b404\b|endpoint not found/i.test(err)) return fail("endpoint",
        "Responses endpoint not found. Check API routing.", "找不到 Responses 接口，请检查 API 地址和网络代理。");
      if (/context_length_exceeded|context window|maximum context length|input too long|\b413\b/i.test(err)) return fail("context",
        "Input too large. Select less text or fewer images.", "输入超出限制。请减少选中的文字或图片。");
      if (/\b400\b|invalid_request_error|unsupported.parameter|invalid.parameter|bad request/i.test(err)) return fail("request",
        "Codex rejected the request. Check model and input compatibility.", "Codex 拒绝了请求参数。请检查模型与输入内容是否兼容。");
      if (/\b5\d\d\b|server_error|server is overloaded/i.test(err)) return fail("server",
        "Codex server error. Try again later.", "Codex 服务端错误，请稍后再试。");
      if (/certificate|tls handshake/i.test(err)) return fail("tls",
        "TLS verification failed. Check certificates and proxy settings.", "TLS 验证失败，请检查证书和代理设置。");
      if (/error sending request|connect|timed out|network|dns|stream (?:disconnected|closed)/i.test(err)) return fail("network",
        "Cannot reach the Responses API. Check network and proxy settings.", "无法连接 Responses 接口，请检查网络和代理设置。");
      if (/unexpected argument|unknown (?:option|flag)|failed to load config/i.test(err)) return fail("cli",
        "Codex rejected its startup options. Check the installed CLI version.", "Codex 不支持启动参数，请检查 CLI 版本。");
      return fail("unknown", "Codex exited " + exitCode + ". Run Tools → Silent Notes – Test GPT connection…",
        "Codex 退出码 " + exitCode + "，未识别错误。请在工具菜单测试 GPT 连接。");
    },

    // Codex echoes the prompt on stderr. Drain both pipes concurrently, and
    // only use stdout as the answer. Never forward raw Codex diagnostics.
    async runCLI(options, prompt, provider, timeout = 300000) {
      let { Subprocess } = ChromeUtils.importESModule("resource://gre/modules/Subprocess.sys.mjs");
      let proc = await Subprocess.call({ ...options, stderr: "pipe" });
      async function read(pipe, limit = Infinity) {
        let out = "", chunk;
        while ((chunk = await pipe.readString())) out = (out + chunk).slice(-limit);
        return out.trim();
      }
      let send = async () => {
        try { if (prompt) await proc.stdin.write(prompt); }
        finally { await proc.stdin.close(); }
      };
      let timedOut = false;
      let timer = provider === "gpt" && setTimeout(() => {
        timedOut = true;
        proc.kill();
      }, timeout);
      try {
        let [answer, err, { exitCode }] = await Promise.all([
          read(proc.stdout), read(proc.stderr, 4096), proc.wait(), send(),
        ]).catch(async e => {
          await proc.kill();
          throw e;
        });
        if (timedOut) throw new Error("Codex timed out after " + timeout / 1000 + " seconds.");
        if (provider === "gpt" && options.arguments[0] === "login" && exitCode !== -9) {
          // login status normally prints to stderr. Never forward its raw
          // output, which can include part of a credential in other modes.
          if (exitCode === 0 && /^Logged in using ChatGPT(?:\s|$)/im.test(answer + "\n" + err)) return true;
          this.log("Codex ChatGPT login unavailable");
          throw new Error(this.local("Run codex login in Terminal and choose ChatGPT.",
            "请在终端运行 codex login，选择使用 ChatGPT 登录。"));
        }
        if (exitCode !== 0) {
          if (provider === "claude") throw new Error(err || answer || "Claude exited " + exitCode);
          throw this.codexError(exitCode, err);
        }
        if (!answer) throw new Error("No answer returned by " + provider + ".");
        return answer;
      } finally {
        if (timer) clearTimeout(timer);
      }
    },

    async runClaude(prompt, images, model) {
      let args = ["-p", "--output-format", "text"];
      let tools = this.pref("allowedTools");
      if (tools) args.push("--allowedTools", tools);
      if (model) args.push("--model", model);
      for (let dir of new Set(images.map(path => PathUtils.parent(path)))) args.push("--add-dir", dir);
      return this.runCLI({
        command: await this.findBinary("claude"),
        arguments: args,
        workdir: PathUtils.join(Zotero.DataDirectory.dir, "claude-code"),
        environment: {
          PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
          CODEX_API_KEY: null, OPENAI_API_KEY: null,
        },
        environmentAppend: true,
      }, prompt, "claude");
    },

    async runGPT(prompt, images, model, timeout) {
      let args = [
        "exec", "--ephemeral", "--skip-git-repo-check", "--ignore-user-config",
        "--sandbox", "read-only", "--color", "never", "--model", model,
        "--disable", "shell_tool", "--disable", "apps", "--disable", "view_image",
        "--disable", "hooks", "--disable", "plugins", "--disable", "shell_snapshot",
        "-c", "features.multi_agent=false", "-c", "features.goals=false",
        "-c", 'web_search="disabled"', "-c", 'approval_policy="never"',
        "-c", "project_doc_max_bytes=0", "-c", 'model_provider="silent_notes"',
        "-c", 'model_providers.silent_notes={name="OpenAI",requires_openai_auth=true,supports_websockets=false,request_max_retries=0,stream_max_retries=0}',
      ];
      if (this.pref("gptFastMode")) {
        args.push("--enable", "fast_mode", "-c", 'service_tier="priority"');
      }
      for (let image of images) args.push("--image", image);
      return this.runCodex(args, prompt, timeout);
    },

    // The CLI owns authentication. Check the login mode before every prompt
    // without changing the user's login or loading the user's project config.
    async runCodex(args, prompt, timeout) {
      let bin = await this.codexExecutable();
      let home = Services.dirsvc.get("Home", Ci.nsIFile).path;
      let dir = Services.dirsvc.get("TmpD", Ci.nsIFile);
      dir.append("silent-notes");
      dir.createUnique(Ci.nsIFile.DIRECTORY_TYPE, 0o700);
      try {
        let options = {
          command: bin,
          workdir: dir.path,
          environment: {
            PATH: PathUtils.parent(bin) + ":/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
            HOME: home, CODEX_HOME: PathUtils.join(home, ".codex"), CODEX_SQLITE_HOME: dir.path,
          },
          environmentAppend: false,
        };
        await this.runCLI({ ...options, arguments: ["login", "status"] }, "", "gpt", 10000);
        if (!args) return;
        let tmp = JSON.stringify(dir.path);
        return await this.runCLI({
          ...options, arguments: [...args, "-c", "log_dir=" + tmp, "-c", "sqlite_home=" + tmp, "-"],
        }, prompt, "gpt", timeout);
      } finally {
        await IOUtils.remove(dir.path, { recursive: true }).catch(() => this.log("Codex temp cleanup failed"));
      }
    },

    // ---- context gathering ----------------------------------------------
    describeParent(item) {
      if (item.isNote() && item.parentItem) item = item.parentItem;
      let att = item.isAnnotation() ? item.parentItem : item.isAttachment() ? item : null;
      let reg = (att && att.parentItem) || (item.isRegularItem() ? item : null);
      if (!reg) {
        // standalone PDF (no parent item): describe the file itself; the
        // answer becomes a standalone note related to it
        if (!att) return { reg: item.isNote() ? item : null, text: "" };
        return { reg: att, text: `Document: ${att.getField("title")}\nFile: ${att.attachmentFilename || ""}` };
      }
      let f = (k) => reg.getField(k);
      return {
        reg,
        text: `Paper: ${f("title")}\nAuthors: ${reg.getCreators().map(c => c.lastName).join(", ")}\nYear: ${f("date")}\nDOI: ${f("DOI")}\nAbstract: ${f("abstractNote")}`,
      };
    },

    fmtAnnotation(a) {
      let t = a.annotationText || "", c = a.annotationComment || "";
      return `[p.${a.annotationPageLabel || "?"} ${a.annotationType}] ${t}${c ? "\n  my note: " + c : ""}`;
    },

    // zotero://open-pdf link that jumps back to the annotation in the reader
    annotationLink(it) {
      let att = it.parentItem;
      let lib = Zotero.Libraries.get(it.libraryID);
      let base = lib.libraryType === "group" ? `groups/${lib.groupID}` : "library";
      return `zotero://open-pdf/${base}/items/${att.key}?annotation=${it.key}`;
    },

    // Image/ink annotations have a PNG render in Zotero's own cache
    // (<data dir>/cache/library/KEY.png). Returns the absolute path or null.
    async annotationImage(it) {
      if (!["image", "ink"].includes(it.annotationType)) return null;
      try {
        let src = Zotero.Annotations.getCacheImagePath(it);
        if (!(await IOUtils.exists(src)) && it.parentItem?.isPDFAttachment()) {
          await Zotero.PDFWorker.renderAttachmentAnnotations(it.parentItemID);
        }
        return (await IOUtils.exists(src)) ? src : null;
      } catch (e) {
        this.log("no image for " + it.key + ": " + e);
        return null;
      }
    },

    // ---- main entry ------------------------------------------------------
    async ask(items, extra = {}) {
      let triggers = items.map(it => this.triggerFor(it)).filter(Boolean);
      let provider = extra.provider || triggers[0]?.provider || this.pref("defaultProvider");
      let key = JSON.stringify([provider, items.map(i => i.id), extra.text, triggers.map(t => t.original)]);
      if (this.busy.has(key)) return;
      this.busy.add(key);
      try {
        if (!["claude", "gpt"].includes(provider)) {
          throw new Error("Set " + this.PREF + "defaultProvider to claude or gpt.");
        }
        if (triggers.some(t => t.provider !== provider)) {
          throw new Error("Selection contains a request for a different model. Use the matching menu or remove the @ marker.");
        }
        let gpt = provider === "gpt";
        let model = String(this.pref(gpt ? "gptModel" : "model") || "").trim();
        if (gpt && !model) throw new Error("Set " + this.PREF + "gptModel in Config Editor.");
        for (let { item } of triggers) {
          clearTimeout(this.timers.get(item.id));
          this.timers.delete(item.id);
        }
        let first = items[0];
        let { reg, text } = this.describeParent(first);
        if (!reg) throw new Error("no parent item to attach the answer to");
        // Only Claude needs a local path. GPT receives each PNG as an attachment.
        let parts = [], sources = [], images = [];
        let instruction = triggers.map(t => t.instruction).filter(Boolean).join("\n") || this.pref("defaultPrompt");
        for (let it of items) {
          let triggered = triggers.some(t => t.item === it);
          if (it.isAnnotation()) {
            parts.push(this.fmtAnnotation(it));
            let img = await this.annotationImage(it);
            if (img) {
              images.push(img);
              parts.push(gpt ? `  attached image ${images.length}`
                : `  image of this region: ${img} (open it with the Read tool)`);
            }
            sources.push({
              text: it.annotationText || "",
              comment: triggered ? "" : it.annotationComment || "",
              color: it.annotationColor,
              page: it.annotationPageLabel,
              href: this.annotationLink(it),
              image: img,
            });
          } else if (it.isNote()) {
            let n = this.noteText(it.getNote());
            parts.push("Note: " + n);
            if (!triggered) sources.push({ text: n.length > 300 ? n.slice(0, 300) + "…" : n });
          }
        }
        if (extra.text) {
          parts.push(`[selection] ${extra.text}`);
          sources.push({ text: extra.text });
        }
        let prompt = `${text}\n\nHighlights / notes:\n${parts.join("\n")}\n\nTask: ${instruction}\n\n${this.pref("answerStyle")}\n\n${this.TITLE_RULE}`;
        this.log("asking " + provider + " for item " + reg.id);
        let answer = gpt ? await this.runGPT(prompt, images, model) : await this.runClaude(prompt, images, model);
        await this.writeNote(reg, instruction, sources, answer, provider, model);
        await this.markDone(triggers);
        this.log("answer saved under item " + reg.id);
      } catch (e) {
        this.log("request failed for " + provider);
        let pw = new Zotero.ProgressWindow({ closeOnClick: true });
        pw.changeHeadline(this.providers[provider] || "Silent Notes");
        pw.addDescription(String(e.message || e));
        pw.show(); pw.startCloseTimer(6000);
      } finally {
        this.busy.delete(key);
      }
    },

    // ---- @claude and @gpt in annotation comments and notes ----------------
    timers: new Map(),

    noteText(html) {
      let text = html.replace(/<[^>]+>/g, " ");
      return Zotero.Utilities.unescapeHTML(text).replace(/\s+/g, " ").trim();
    },

    triggerFor(item) {
      let original, match;
      if (item.isAnnotation()) {
        original = item.annotationComment || "";
        match = original.match(/^\s*@(claude|gpt)\b/i);
      } else if (item.isNote()) {
        original = item.getNote();
        // Ignore inline mentions and examples in generated answers.
        match = original.match(/^(?:<[^>]+>|\s|&nbsp;)*@(claude|gpt)\b/i);
        if (match && (item.hasTag("claude") || item.hasTag("gpt"))) return null;
      }
      if (!match) return null;
      let provider = match[1].toLowerCase();
      let end = match.index + match[0].length;
      let rest = original.slice(end);
      let done = original.slice(0, end - provider.length - 1) + "#" + provider + rest;
      return { item, original, provider, done, instruction: item.isNote() ? this.noteText(rest) : rest.trim() };
    },

    // Only acknowledge the exact request whose answer was saved. The user may
    // have edited the prompt or changed providers while the CLI was running.
    async markDone(triggers) {
      for (let { item, original, done } of triggers) {
        if (item.isAnnotation()) {
          if (item.annotationComment !== original) continue;
          item.annotationComment = done;
        } else {
          if (item.getNote() !== original) continue;
          item.setNote(done);
        }
        await item.saveTx({ skipSelect: true });
      }
    },

    observer: {
      notify(event, type, ids) {
        if (type !== "item" || (event !== "add" && event !== "modify")) return;
        for (let id of ids) {
          let item = Zotero.Items.get(id);
          clearTimeout(ClaudeCode.timers.get(id));
          ClaudeCode.timers.delete(id);
          if (!item || !ClaudeCode.triggerFor(item)) continue;
          // Comments and notes save while typing. Wait for the final text.
          ClaudeCode.timers.set(id, setTimeout(() => {
            ClaudeCode.timers.delete(id);
            let fresh = Zotero.Items.get(id);
            if (fresh && ClaudeCode.triggerFor(fresh)) ClaudeCode.ask([fresh]);
          }, 4000));
        }
      },
    },

    // Minimal markdown -> note HTML: headings, lists, bold/italic/code, paragraphs
    mdToHtml(md) {
      let inline = s => this.esc(s)
        .replace(/`([^`]+)`/g, "<code>$1</code>")
        .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
        .replace(/(^|[^*])\*([^*\s][^*]*)\*/g, "$1<em>$2</em>");
      let html = [], list = null, para = [], table = null;
      let flushPara = () => { if (para.length) html.push(`<p>${para.map(inline).join("<br/>")}</p>`); para = []; };
      let closeList = () => { if (list) html.push(`</${list}>`); list = null; };
      let cells = l => l.trim().replace(/^\||\|$/g, "").split("|").map(c => c.trim());
      let flushTable = () => {
        if (!table) return;
        let [head, ...rows] = table.filter(r => !r.every(c => /^:?-{2,}:?$/.test(c)));
        html.push("<table><tr>" + head.map(c => `<th>${inline(c)}</th>`).join("") + "</tr>" +
          rows.map(r => "<tr>" + r.map(c => `<td>${inline(c)}</td>`).join("") + "</tr>").join("") + "</table>");
        table = null;
      };
      for (let line of md.split("\n")) {
        let m;
        if (/^\s*\|.*\|\s*$/.test(line)) {
          flushPara(); closeList();
          (table ||= []).push(cells(line));
          continue;
        }
        flushTable();
        if (/^\s*([-*_])\s*\1\s*\1[\s\1]*$/.test(line)) {
          flushPara(); closeList();
          html.push("<hr/>");
        } else if ((m = line.match(/^>\s?(.*)/))) {
          flushPara(); closeList();
          html.push(`<blockquote><p>${inline(m[1])}</p></blockquote>`);
        } else if ((m = line.match(/^(#{1,6})\s+(.*)/))) {
          flushPara(); closeList();
          let n = Math.max(3, m[1].length); // h2 is the note title
          html.push(`<h${n}>${inline(m[2])}</h${n}>`);
        } else if ((m = line.match(/^\s*(?:([-*+])|\d+[.)])\s+(.*)/))) {
          flushPara();
          let tag = m[1] ? "ul" : "ol";
          if (list !== tag) { closeList(); html.push(`<${tag}>`); list = tag; }
          html.push(`<li>${inline(m[2])}</li>`);
        } else if (!line.trim()) {
          flushPara(); closeList();
        } else {
          closeList(); para.push(line);
        }
      }
      flushTable(); flushPara(); closeList();
      return html.join("");
    },

    esc(s) { return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"); },

    // Note layout:
    //   ## <conversation name>              (TITLE line; fallback: comment/question/highlight)
    //   Model · date · p.N
    //   > “highlight” (in its own colour)  p.N ↗   + embedded figure / your comment
    //   ---
    //   <answer>
    // Asked of every answer, independent of the user-editable answerStyle pref
    TITLE_RULE: "Before everything else, output one line `TITLE: <name>`: a short, specific name for this conversation " +
      "(like a chat title) that says what was actually discussed, e.g. `TITLE: 惠更斯原理与其历史贡献`. " +
      "Same language as the answer, at most 20 Chinese characters or 8 English words, no quotes, no trailing punctuation.",

    // Pull the "TITLE: ..." line off the answer; returns [title|null, rest]
    splitTitle(answer) {
      let m = answer.match(/^\s*(?:#+\s*)?(?:\*\*)?(?:TITLE|标题)(?:\*\*)?\s*[:：]\s*(?:\*\*)?(.+?)(?:\*\*)?\s*(?:\n|$)/i);
      if (!m) return [null, answer];
      let t = m[1].replace(/^["“'`]+|["”'`。.]+$/g, "").trim();
      return [t || null, answer.slice(m[0].length).trim()];
    },

    clip(s, n) { s = s.replace(/\s+/g, " ").trim(); return s.length > n ? s.slice(0, n - 1) + "…" : s; },

    async writeNote(reg, instruction, sources, answer, provider, model) {
      let [named, body] = this.splitTitle(answer);
      if (!body.trim()) throw new Error("The model returned a title without an answer.");
      answer = body;
      let custom = instruction !== this.pref("defaultPrompt");
      let fallback = sources.find(s => s.comment)?.comment || (custom && instruction) || sources.find(s => s.text)?.text || this.providers[provider];
      let title = named || this.clip(fallback, 40);
      let pages = [...new Set(sources.map(s => s.page).filter(Boolean))];
      let when = new Date().toLocaleString(undefined, { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
      let label = provider === "gpt" ? model.replace(/^gpt-/i, "GPT-")
        : "Claude " + model.replace(/^claude-/, "").replace(/-(\d+)-(\d+)$/, " $1.$2");
      let meta = [label.trim(), when, pages.length && "p." + pages.join(", ")]
        .filter(Boolean).join(" · ");

      let quotes = sources.map((s, i) => {
        let html = "";
        if (s.text) {
          let bg = s.color ? ` style="background-color: ${s.color}80"` : "";
          html += `<p><span${bg}>“${this.esc(s.text)}”</span>`;
          if (s.href) html += ` <a href="${this.esc(s.href)}">p.${this.esc(s.page || "?")} ↗</a>`;
          html += `</p>`;
        } else if (s.href) {
          html += `<p><a href="${this.esc(s.href)}">Figure, p.${this.esc(s.page || "?")} ↗</a></p>`;
        }
        if (s.image) html += `@@IMG${i}@@`;
        if (s.comment) html += `<p>✎ ${this.esc(s.comment)}</p>`;
        return html;
      }).join("");

      if (custom) quotes += `<p><strong>问：</strong>${this.esc(instruction)}</p>`;

      let html = `<h2>${this.esc(title)}</h2>` +
        `<p><span style="color: #937562">${this.esc(meta)}</span></p>` +
        (quotes ? `<blockquote>${quotes}</blockquote>` : "") +
        `<hr/>${this.mdToHtml(answer)}`;

      let note = new Zotero.Item("note");
      note.libraryID = reg.libraryID;
      let standalone = !reg.isRegularItem();
      if (standalone) note.setCollections(reg.getCollections());
      else note.parentID = reg.id;
      note.setNote(html.replace(/@@IMG\d+@@/g, ""));
      note.addTag(provider);
      await note.saveTx();
      if (standalone) {
        // Link standalone items both ways so they show up under "Related".
        note.addRelatedItem(reg);
        reg.addRelatedItem(note);
        await note.saveTx({ skipSelect: true });
        await reg.saveTx({ skipSelect: true });
      }

      // embed figures as note attachments (needs the saved note's id)
      if (sources.some(s => s.image)) {
        let win = Zotero.getMainWindow();
        for (let [i, s] of sources.entries()) {
          if (!s.image) continue;
          let img = "";
          try {
            let blob = new win.Blob([await IOUtils.read(s.image)], { type: "image/png" });
            let att = await Zotero.Attachments.importEmbeddedImage({ blob, parentItemID: note.id });
            img = `<p><img data-attachment-key="${att.key}"/></p>`;
          } catch (e) {
            this.log("could not embed image: " + e);
          }
          html = html.replace(`@@IMG${i}@@`, img);
        }
        note.setNote(html);
        await note.saveTx();
      }
    },

    // ---- reader hooks ----------------------------------------------------
    readerAnnotationMenu({ reader, params, append }) {
      // Copy content-scope values before the menu command runs.
      let ids = Array.from(params.ids, String);
      let libraryID = reader._item.libraryID;
      for (let [provider, label] of Object.entries(ClaudeCode.providers)) {
        append({
          label: "Ask " + label,
          onCommand() {
            let items = ids.map(id => Zotero.Items.getByLibraryAndKey(libraryID, id)).filter(Boolean);
            if (items.length) ClaudeCode.ask(items, { provider });
          },
        });
      }
    },

    readerSelectionPopup({ reader, doc, params, append }) {
      let att = reader._item;
      let text = String(params.annotation?.text || "");
      let row = doc.createElement("div");
      row.style.cssText = "display:flex;gap:6px;width:100%;margin-top:4px";
      for (let provider of Object.keys(ClaudeCode.providers)) {
        let btn = doc.createElement("button");
        btn.textContent = provider === "gpt" ? "Ask GPT" : "Ask Claude";
        btn.style.cssText = "flex:1;padding:5px 6px;border-radius:8px;border:1px solid #4EA4EF;" +
          "background:#DAE2ED;color:#141521;cursor:pointer";
        btn.addEventListener("click", () => ClaudeCode.ask([att], { text, provider }));
        row.appendChild(btn);
      }
      append(row);
    },

    // ---- main window menus ------------------------------------------------
    addToWindow(window) {
      let doc = window.document;
      let addCommand = (menuID, id, label, action) => {
        let menu = doc.getElementById(menuID);
        if (!menu || doc.getElementById(id)) return;
        let mi = doc.createXULElement("menuitem");
        mi.id = id;
        mi.setAttribute("label", label);
        mi.addEventListener("command", action);
        menu.appendChild(mi);
      };
      for (let [provider, label] of Object.entries(this.providers)) {
        addCommand("zotero-itemmenu", provider + "-code-item-menu", "Ask " + label,
          () => this.askLibrarySelection(window, provider));
      }
      addCommand("menu_ToolsPopup", "silent-notes-login",
        this.local("Silent Notes – Codex login status…", "Silent Notes – Codex 登录状态…"),
        () => this.checkLogin(window));
      addCommand("menu_ToolsPopup", "silent-notes-test",
        this.local("Silent Notes – Test GPT connection…", "Silent Notes – 测试 GPT 连接…"),
        () => this.testGPT(window));
      window.addEventListener("keydown", this.onKeyDown, true);
    },

    removeFromWindow(window) {
      for (let id of ["claude-code-item-menu", "gpt-code-item-menu", "silent-notes-login", "silent-notes-test"]) {
        window.document.getElementById(id)?.remove();
      }
      window.removeEventListener("keydown", this.onKeyDown, true);
    },

    askLibrarySelection(window, provider) {
      let targets = [];
      for (let it of window.ZoteroPane.getSelectedItems()) {
        if (it.isNote()) targets.push(it);
        else if (it.isRegularItem()) {
          for (let a of it.getAttachments()) {
            let att = Zotero.Items.get(a);
            if (att.isFileAttachment()) targets.push(...att.getAnnotations());
          }
        } else if (it.isFileAttachment()) targets.push(...it.getAnnotations());
      }
      if (targets.length) return this.ask(targets, { provider });
      else this.log("hotkey: nothing selected to send");
    },

    // ---- hotkey (default ⌘⇧E / Ctrl+Shift+E) --------------------------------
    // In the reader: selected annotations, else selected text.
    // In the library: the selected items (same as the context menu).
    onKeyDown(event) {
      let key = String(ClaudeCode.pref("shortcutKey") || "E").toUpperCase();
      let accel = Zotero.isMac ? event.metaKey : event.ctrlKey;
      if (!accel || !event.shiftKey || event.altKey || event.key.toUpperCase() !== key) return;
      event.preventDefault();
      event.stopPropagation();
      let win = event.currentTarget;
      let reader = Zotero.Reader.getByTabID(win.Zotero_Tabs.selectedID);
      if (!reader) return ClaudeCode.askLibrarySelection(win);
      ClaudeCode.askReaderSelection(reader);
    },

    askReaderSelection(reader) {
      let att = reader._item;
      let internal = reader._internalReader;
      // copy content-scope values into plain chrome strings before using them
      let ids = Array.from(internal?._state?.selectedAnnotationIDs || [], String);
      let items = ids.map(id => Zotero.Items.getByLibraryAndKey(att.libraryID, id)).filter(Boolean);
      if (items.length) return this.ask(items);

      let view = internal?._lastView || internal?._primaryView;
      let text = "";
      try {
        let ranges = view?._selectionRanges;
        if (ranges?.length) text = Array.from(ranges, r => String(r.text || "")).join("\n");
        if (!text) text = String(view?._iframeWindow?.getSelection()?.toString() || "");
      } catch (e) {
        this.log("hotkey: could not read selection: " + e);
      }
      text = text.trim();
      if (text) return this.ask([att], { text });
      this.log("hotkey: select an annotation or some text first");
    },
  };

  // Zotero.Reader listeners must be registered after Zotero is ready
  await Zotero.initializationPromise;
  await IOUtils.makeDirectory(PathUtils.join(Zotero.DataDirectory.dir, "claude-code"), { ignoreExisting: true });
  ClaudeCode.observerID = Zotero.Notifier.registerObserver(ClaudeCode.observer, ["item"], "claude-code");
  Zotero.Reader.registerEventListener("createAnnotationContextMenu", ClaudeCode.readerAnnotationMenu, id);
  Zotero.Reader.registerEventListener("renderTextSelectionPopup", ClaudeCode.readerSelectionPopup, id);
  for (let w of Zotero.getMainWindows()) ClaudeCode.addToWindow(w);
  ClaudeCode.log(`started v${version}`);
}

function onMainWindowLoad({ window }) { ClaudeCode?.addToWindow(window); }
function onMainWindowUnload({ window }) { ClaudeCode?.removeFromWindow(window); }

function shutdown() {
  if (!ClaudeCode) return;
  Zotero.Notifier.unregisterObserver(ClaudeCode.observerID);
  for (let t of ClaudeCode.timers.values()) clearTimeout(t);
  Zotero.Reader.unregisterEventListener("createAnnotationContextMenu", ClaudeCode.readerAnnotationMenu);
  Zotero.Reader.unregisterEventListener("renderTextSelectionPopup", ClaudeCode.readerSelectionPopup);
  for (let w of Zotero.getMainWindows()) ClaudeCode.removeFromWindow(w);
  ClaudeCode = undefined;
}
