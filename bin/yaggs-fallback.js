'use strict';

/**
 * Minimal @vexify-org/yaggs-compatible CLI shim.
 *
 * Used when the optional dependency @vexify-org/yaggs is not installed
 * (offline install, private registry unreachable, lockfile drift, …).
 * Without this shim, bin/jsql crashed on every invocation — even --help /
 * --version — because the top-level `require('@vexify-org/yaggs')` threw.
 *
 * The shim mirrors the fluent API surface bin/jsql relies on:
 *   .usage(str).option(name, cfg).command(name, desc, builder, handler)
 *   .middleware(fn).run(argv)
 *
 * It captures every command handler registered via the fluent chain and
 * dispatches to it with a minimal `--key value` / `--flag` argument parse.
 * This keeps --help/--version and the core commands (serve, export, import,
 * mod, plugin, …) working even when the optional dependency is absent.
 */

function buildYaggsFallback(pkg) {
  // 与 @vexify-org/yaggs 的调用形态一致：buildYaggsFallback(pkg)({ pkg }) 返回 CLI 对象。
  return function makeCli(opts) {
    const realPkg = (opts && opts.pkg) || pkg;
    const commands = new Map();
    let usageStr = '';
    const self = {
    usage(u) { usageStr = u; return self; },
    option() { return self; },
    positional() { return self; },
    middleware() { return self; },
    command(name, description, builder, handler) {
      // 兼容两种签名：command(name, descObj) 或 command(name, desc, builder, handler)
      let h = handler;
      let desc = description;
      if (description && typeof description === 'object') {
        desc = description.description;
        if (description.handler) h = description.handler;
      }
      // 提前收集本命令声明的选项与别名，供极简解析器把短旗标映射到长旗标。
      const options = [];
      const collectSub = {
        option(optName, cfg) { options.push([optName, cfg || {}]); return collectSub; },
        positional() { return collectSub; },
      };
      try { if (typeof builder === 'function') builder(collectSub); } catch (_) { /* 收集失败不影响分发 */ }
      commands.set(name, { desc: desc || '', handler: h, builder: builder || (() => {}), options });
      return self;
    },
    // bin/jsql 的 rejectUnknownArgs 通过 parser.commands 回查命令与旗标注册表。
    // 真实 yaggs 暴露 parser；降级 shim 之前没有这个属性，导致整段未知旗标拦截被
    // 跳过（`jsql version --bogus-flag` 打印版本号后 exit 0）。这里补一个只读视图，
    // 并把 shim 内建的 help/version 也算作已注册命令（它们由 run() 直接分发）。
    get parser() {
      const cmds = Object.fromEntries(commands);
      if (!cmds.help) cmds.help = { desc: 'Show help', handler: null, builder: () => {} };
      if (!cmds.version) cmds.version = { desc: 'Print version', handler: null, builder: () => {} };
      return { commands: cmds };
    },
    async run(argv) {
      const args = (argv || []).slice();
      const first = args[0];

      if (!first || first === '--help' || first === '-h' || first === 'help') {
        console.log(usageStr || `jsql ${realPkg.version} — embedded SQL CLI`);
        console.log('Usage: jsql <command> [options]');
        if (commands.size) {
          console.log('');
          console.log('Commands:');
          for (const [name, c] of commands) {
            console.log(`  ${name.padEnd(12)} ${c.desc}`);
          }
        }
        console.log('');
        console.log('Note: optional dependency @vexify-org/yaggs is not installed; full argument parsing is unavailable.');
        console.log('      Install it with `npm install @vexify-org/yaggs` to restore rich argument parsing.');
        return;
      }

      if (first === '--version' || first === '-v' || first === 'version') {
        console.log(realPkg.version);
        return;
      }

      const cmd = commands.get(first);
      if (!cmd) {
        console.error(`Unknown command: ${first}`);
        console.error('Run `jsql --help` for the list of commands.');
        process.exitCode = 1;
        return;
      }

      // 子命令级 --help/-h：在进入 handler 之前拦截，避免降级模式下
      // `serve`/`redis` 起常驻服务、`star` 走 OAuth、`bench` 真跑基准、
      // `uninstall` 进入删除确认流程（对照真实 yaggs 在 parse 阶段即拦 result.help）。
      const HELP_FLAGS = new Set(['--help', '-h', 'help']);
      if (args.slice(1).some((a) => HELP_FLAGS.has(a))) {
        const opts = [];
        const sub = {
          option(name, cfg) { opts.push({ name, cfg: cfg || {} }); return sub; },
          positional() { return sub; },
        };
        try { cmd.builder(sub); } catch (_) { /* 选项收集失败不影响帮助输出 */ }
        console.log(`Usage: jsql ${first} [options]`);
        if (cmd.desc) console.log(`  ${cmd.desc}`);
        if (opts.length) {
          console.log('');
          console.log('Options:');
          for (const o of opts) {
            const alias = Array.isArray(o.cfg.alias) && o.cfg.alias.length ? `, -${o.cfg.alias[0]}` : '';
            const desc = o.cfg.description || '';
            console.log(`  --${o.name}${alias}  ${desc}`);
          }
        }
        console.log('');
        console.log('Note: optional dependency @vexify-org/yaggs is not installed; full argument parsing is unavailable.');
        return;
      }

      // 选项别名映射：短旗标（如 -d）归一到长旗标（--data-dir），与真实 yaggs 行为一致。
      const aliasMap = new Map();
      for (const [optName, cfg] of cmd.options) {
        const aliases = cfg && cfg.alias;
        if (Array.isArray(aliases)) aliases.forEach(a => aliasMap.set(a, optName));
        else if (typeof aliases === 'string') aliasMap.set(aliases, optName);
      }

      // 极简参数解析：--key value / --key=value / --flag，以及位置参数。
      const parsed = { _: [] };
      const put = (key, val) => {
        const long = aliasMap.get(key) || key;
        parsed[long] = val;
        parsed[key] = val;
      };
      for (let i = 1; i < args.length; i++) {
        const a = args[i];
        if (a.startsWith('--')) {
          const eq = a.indexOf('=');
          if (eq !== -1) {
            parsed[a.slice(2, eq)] = a.slice(eq + 1);
          } else {
            const nxt = args[i + 1];
            if (nxt !== undefined && !nxt.startsWith('-')) { parsed[a.slice(2)] = nxt; i++; }
            else parsed[a.slice(2)] = true;
          }
        } else if (a.startsWith('-') && a.length > 1) {
          const key = a.slice(1);
          const nxt = args[i + 1];
          if (nxt !== undefined && !nxt.startsWith('-')) { put(key, nxt); i++; }
          else put(key, true);
        } else {
          parsed._.push(a);
        }
      }

      if (cmd.handler) return cmd.handler(parsed);
      console.error(`Command '${first}' has no handler.`);
      process.exitCode = 1;
    },
    };
    return self;
  };
}

module.exports = { buildYaggsFallback };
