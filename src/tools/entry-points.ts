import { readdirSync, statSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { resolveRoot, toPosix } from '../core/paths.js';
import { walk, type WalkResult } from '../core/walker.js';
import { readFileSafe } from '../core/utils.js';
import { parsePackageJson, detectAll, WEB_FRAMEWORKS } from '../core/config-detector.js';
import type { EntryPointsOutput, EntryPoint, RouteInfo, CliCommand } from '../types/index.js';
import type { CacheManager } from '../core/cache.js';

export interface EntryPointsOptions {
  preWalk?: WalkResult;
  detectedFrameworks?: string[];
}

export async function getEntryPoints(
  root: string | undefined,
  cache: CacheManager,
  options: EntryPointsOptions = {},
): Promise<EntryPointsOutput> {
  const projectRoot = resolveRoot(root);
  const entryPoints: EntryPoint[] = [];
  const seenEntries = new Set<string>();
  const routes: RouteInfo[] = [];
  const seenRoutes = new Set<string>();
  const cliCommands: CliCommand[] = [];

  const addEntry = (ep: EntryPoint) => {
    const normPath = toPosix(ep.path).replace(/^\.\//, '');
    const key = `${ep.kind}:${normPath}`;
    if (seenEntries.has(key)) return;
    seenEntries.add(key);
    entryPoints.push({ ...ep, path: normPath });
  };

  const addRoute = (r: RouteInfo) => {
    const key = `${r.method}:${r.path}:${r.file}`;
    if (seenRoutes.has(key)) return;
    seenRoutes.add(key);
    routes.push(r);
  };

  // ── 1. Config-driven detection ──
  const pkg = parsePackageJson(projectRoot);
  if (pkg) {
    if (pkg.main && typeof pkg.main === 'string') {
      addEntry({ path: pkg.main, kind: 'main', via: 'package.json:main' });
    }
    if (pkg.module && typeof pkg.module === 'string') {
      addEntry({ path: pkg.module, kind: 'main', via: 'package.json:module' });
    }
    if (pkg.bin) {
      if (typeof pkg.bin === 'string') {
        addEntry({ path: pkg.bin, kind: 'bin', via: 'package.json:bin' });
      } else if (typeof pkg.bin === 'object') {
        for (const [name, p] of Object.entries(pkg.bin as Record<string, string>)) {
          cliCommands.push({ name, command: name, description: `CLI: ${name}` });
          addEntry({ path: p, kind: 'cli', via: `package.json:bin.${name}` });
        }
      }
    }
    if (pkg.scripts && Array.isArray(pkg.scripts)) {
      for (const script of pkg.scripts) {
        if (['dev', 'start', 'build', 'test', 'lint', 'deploy', 'watch', 'serve'].includes(script as string)) {
          cliCommands.push({
            name: script as string,
            command: `npm run ${script}`,
            description: `npm script: ${script}`,
          });
        }
      }
    }
  }

  // Cargo.toml bins
  if (existsSync(join(projectRoot, 'Cargo.toml'))) {
    const cargo = readFileSafe(join(projectRoot, 'Cargo.toml'));
    if (cargo) {
      const nameMatch = cargo.match(/^name\s*=\s*"([^"]+)"/m);
      const mainMatch = cargo.match(/^path\s*=\s*"([^"]+)"/m);
      if (nameMatch && mainMatch) {
        addEntry({ path: mainMatch[1]!, kind: 'bin', via: 'Cargo.toml:[[bin]]' });
      }
      if (existsSync(join(projectRoot, 'src', 'main.rs'))) {
        addEntry({ path: 'src/main.rs', kind: 'main', via: 'convention: rust' });
      }
    }
  }

  // Go module
  if (existsSync(join(projectRoot, 'go.mod'))) {
    const cmdDir = join(projectRoot, 'cmd');
    if (existsSync(cmdDir)) {
      try {
        for (const cmd of readdirSync(cmdDir)) {
          const cmdPath = join(cmdDir, cmd);
          try {
            if (statSync(cmdPath).isDirectory() || cmd.endsWith('.go')) {
              addEntry({ path: `cmd/${cmd}`, kind: 'main', via: 'convention: go cmd' });
            }
          } catch {}
        }
      } catch {}
    }
    if (existsSync(join(projectRoot, 'main.go'))) {
      addEntry({ path: 'main.go', kind: 'main', via: 'convention: go' });
    }
  }

  // Python
  if (existsSync(join(projectRoot, 'manage.py'))) {
    addEntry({ path: 'manage.py', kind: 'main', via: 'convention: django' });
  }
  if (existsSync(join(projectRoot, 'main.py'))) {
    addEntry({ path: 'main.py', kind: 'main', via: 'convention: python' });
  }
  if (existsSync(join(projectRoot, 'app.py'))) {
    addEntry({ path: 'app.py', kind: 'main', via: 'convention: python' });
  }

  // ── 2. Convention-based detection (reuses shared walk!) ──
  const walkResult = options.preWalk ?? walk(projectRoot, { maxDepth: 6, includeTests: false });
  const nonTestEntries = walkResult.entries.filter(
    e => !e.isDir && !e.relative.startsWith('test/') && !e.relative.startsWith('tests/') && !e.relative.startsWith('__tests__/'),
  );

  const entryPatterns = [
    { pattern: /^src\/index\.(ts|tsx|js|jsx|mjs)$/, kind: 'main' as const, via: 'convention: index' },
    { pattern: /^index\.(ts|tsx|js|jsx)$/, kind: 'main' as const, via: 'convention: root index' },
    { pattern: /^src\/main\.(ts|tsx|js|py|go|rs)$/, kind: 'main' as const, via: 'convention: main' },
    { pattern: /^src\/app\.(ts|tsx|js|py)$/, kind: 'main' as const, via: 'convention: app' },
    { pattern: /^src\/server\.(ts|js)$/, kind: 'main' as const, via: 'convention: server' },
  ];

  for (const entry of nonTestEntries) {
    for (const { pattern, kind, via } of entryPatterns) {
      if (pattern.test(entry.relative)) {
        addEntry({ path: entry.relative, kind, via });
      }
    }

    // ── 3. File-based routes (Next.js app/ & src/app/, pages/api, SvelteKit, Nuxt) ──
    if (routes.length < 50) {
      const rel = entry.relative;
      let match: RegExpMatchArray | null;
      if ((match = rel.match(/^(?:src\/)?app\/(.+)\/route\.(ts|js|mjs)$/))) {
        addRoute({ method: 'ALL', path: `/${match[1]}`, handler: 'route handler', file: rel });
      } else if ((match = rel.match(/^(?:src\/)?pages\/api\/(.+)\.(ts|js|mjs)$/))) {
        addRoute({ method: 'ALL', path: `/api/${match[1]!.replace(/\/index$/, '')}`, handler: 'API handler', file: rel });
      } else if ((match = rel.match(/^src\/routes\/(.+)\/\+server\.(ts|js)$/))) {
        addRoute({ method: 'ALL', path: `/${match[1]}`, handler: 'server endpoint', file: rel });
      } else if ((match = rel.match(/^server\/api\/(.+)\.(ts|js)$/))) {
        addRoute({ method: 'ALL', path: `/api/${match[1]}`, handler: 'event handler', file: rel });
      }
    }
  }

  // ── 4. Programmatic route scan — ONLY if a web framework is detected (or cached routes exist)! ──
  const cachedRoutes = typeof (cache as any).getRoutes === 'function' ? cache.getRoutes() : [];
  if (cachedRoutes.length > 0) {
    for (const r of cachedRoutes) {
      if (routes.length >= 50) break;
      addRoute(r);
    }
  } else {
    const frameworks = options.detectedFrameworks ??
      detectAll(projectRoot, (pkg?.allDeps as Record<string, string>) ?? {}).frameworks;
    const hasWebFramework = frameworks.some(f => WEB_FRAMEWORKS.has(f));

    // Also allow route scan when no package.json (e.g. standalone python/go/rust temp fixture in tests)
    const shouldScanRoutes = hasWebFramework || (!pkg && nonTestEntries.length <= 40);

    if (shouldScanRoutes) {
      const routePatterns: Array<{ regex: RegExp; methodIdx: number; pathIdx: number; handlerIdx?: number }> = [
        // Express / Fastify / Hono / Koa (supports named handlers & arrow/async handlers, NO duplicate app./router. overlap!)
        { regex: /\b(?:app|router|server|fastify|api|v\d+)\.(get|post|put|delete|patch|options|head)\s*\(\s*['"](\/[^'"]*)['"]\s*,\s*(?:async\s*)?(?:(\w+)|\()/g, methodIdx: 1, pathIdx: 2, handlerIdx: 3 },
        // NestJS decorators: @Get('/users')
        { regex: /@(Get|Post|Put|Delete|Patch)\s*\(\s*['"]([^'"]*)['"]\s*\)/g, methodIdx: 1, pathIdx: 2 },
        // FastAPI: @app.get('/items') / @router.post('/items')
        { regex: /@(?:app|router)\.(get|post|put|delete|patch)\s*\(\s*['"](\/[^'"]*)['"]/g, methodIdx: 1, pathIdx: 2 },
        // Flask: @app.route('/items', methods=['GET'])
        { regex: /@\w+\.route\s*\(\s*['"](\/[^'"]*)['"](?:\s*,\s*methods\s*=\s*\[([^\]]+)\])?/g, methodIdx: 2, pathIdx: 1 },
        // Go Gin / Echo: r.GET("/users", handler)
        { regex: /\.(GET|POST|PUT|DELETE|PATCH)\s*\(\s*['"](\/[^'"]*)['"]\s*,\s*(\w+)/g, methodIdx: 1, pathIdx: 2, handlerIdx: 3 },
        // Rust Actix / Axum: #[get("/path")] or .route("/path", get(handler))
        { regex: /#\[(get|post|put|delete|patch)\(\s*"(\/[^"]*)"\s*\)\]/g, methodIdx: 1, pathIdx: 2 },
        { regex: /\.route\(\s*"(\/[^"]*)"\s*,\s*(get|post|put|delete|patch)\(\s*(\w+)\s*\)/g, methodIdx: 2, pathIdx: 1, handlerIdx: 3 },
        // Spring Boot: @GetMapping("/users")
        { regex: /@(Get|Post|Put|Delete|Patch)Mapping\s*\(\s*(?:value\s*=\s*)?"(\/[^"]*)"/g, methodIdx: 1, pathIdx: 2 },
      ];

      for (const entry of nonTestEntries) {
        if (!['ts', 'tsx', 'js', 'jsx', 'py', 'go', 'rs', 'java', 'kt'].includes(entry.lang)) continue;
        if (routes.length >= 50) break;

        const content = readFileSafe(entry.path);
        if (!content) continue;

        for (const rp of routePatterns) {
          let match: RegExpExecArray | null;
          rp.regex.lastIndex = 0;
          while ((match = rp.regex.exec(content)) !== null && routes.length < 50) {
            const rawMethod = (match[rp.methodIdx] ?? 'GET').replace(/['"\s]/g, '').toUpperCase();
            const path = match[rp.pathIdx] ?? '/';
            const handler = (rp.handlerIdx ? match[rp.handlerIdx] : undefined) || 'handler';
            addRoute({ method: rawMethod, path, handler, file: entry.relative });
          }
        }
      }
    }
  }

  // ── 5. Test entry points (reuse preWalk when available!) ──
  const testDirs = ['tests', 'test', '__tests__', 'spec'];
  for (const dir of testDirs) {
    if (existsSync(join(projectRoot, dir))) {
      let count: number;
      if (options.preWalk) {
        count = options.preWalk.entries.filter(e => !e.isDir && e.relative.startsWith(`${dir}/`)).length;
      } else {
        const testFiles = walk(join(projectRoot, dir), { maxDepth: 4, includeTests: true });
        count = testFiles.entries.filter(e => !e.isDir).length;
      }
      addEntry({ path: `${dir}/`, kind: 'test', count });
      break;
    }
  }

  return { entryPoints, routes: routes.slice(0, 50), cliCommands };
}
