#!/usr/bin/env node
/**
 * MCP Server — Project Memory
 * Fournit une mémoire persistante de structure de projet pour Claude.
 * Stocke l'index dans .claude/project_map.json et les décisions dans .claude/decisions.json
 */
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js'
import fs from 'node:fs'
import path from 'node:path'

// ── Types ──────────────────────────────────────────────────────────────────

type FileType =
  | 'page' | 'layout' | 'route-api' | 'action'
  | 'component' | 'type' | 'constant' | 'lib'
  | 'migration' | 'config' | 'other'

interface FileEntry {
  path: string
  type: FileType
  tags: string[]
  exports?: string[]
  lastIndexed: string
}

interface RouteEntry {
  path: string
  file: string
  method?: string
  type: 'page' | 'api' | 'layout'
}

interface ProjectMap {
  root: string
  name: string
  framework: string
  indexedAt: string
  files: FileEntry[]
  dependencies: Record<string, string>
  routes: RouteEntry[]
  summary: string
}

interface Decision {
  id: string
  topic: string
  decision: string
  rationale: string
  files: string[]
  tags: string[]
  createdAt: string
}

// ── Constants ──────────────────────────────────────────────────────────────

const SKIP_DIRS = new Set([
  'node_modules', '.git', '.next', 'dist', 'build',
  '.turbo', 'coverage', '.cache', 'out', '.vercel', '.svelte-kit',
])

const SKIP_EXTENSIONS = new Set([
  '.jpg', '.jpeg', '.png', '.gif', '.svg', '.ico', '.webp',
  '.mp4', '.mp3', '.pdf', '.zip', '.tar', '.gz',
  '.woff', '.woff2', '.ttf', '.eot',
  '.lock', '.log', '.map',
])

// ── File Classification ────────────────────────────────────────────────────

function classifyFile(rel: string, content: string): { type: FileType; tags: string[] } {
  const name = path.basename(rel)
  const lower = rel.toLowerCase()
  const tags: string[] = []

  if (name === 'page.tsx' || name === 'page.ts') {
    return { type: 'page', tags: ['page', 'nextjs'] }
  }
  if (name === 'layout.tsx' || name === 'layout.ts') {
    return { type: 'layout', tags: ['layout', 'nextjs'] }
  }
  if (name === 'route.tsx' || name === 'route.ts') {
    return { type: 'route-api', tags: ['api', 'route', 'nextjs'] }
  }
  if (name === 'middleware.ts' || name === 'middleware.tsx') {
    return { type: 'lib', tags: ['middleware', 'auth'] }
  }

  if (content.includes('"use server"') || content.includes("'use server'")) {
    return { type: 'action', tags: ['action', 'server'] }
  }
  if (content.includes('"use client"') || content.includes("'use client'")) {
    tags.push('client', 'component')
  }

  if (lower.includes('/types') || lower.includes('/type') || name.startsWith('types.')) {
    tags.push('types')
    return { type: 'type', tags }
  }
  if (lower.includes('/constants') || lower.includes('/constant')) {
    return { type: 'constant', tags: ['constants'] }
  }
  if (lower.includes('/migrations') || name.endsWith('.sql')) {
    return { type: 'migration', tags: ['sql', 'migration', 'database'] }
  }
  if (lower.includes('/components') || lower.includes('/_components')) {
    tags.push('component', 'ui')
    return { type: 'component', tags }
  }
  if (lower.includes('/lib/') || lower.includes('/utils/')) {
    return { type: 'lib', tags: ['lib', 'utility'] }
  }
  if (name.endsWith('.config.ts') || name.endsWith('.config.js') || name.endsWith('.config.mjs')) {
    return { type: 'config', tags: ['config'] }
  }

  return { type: 'other', tags }
}

function extractExports(content: string): string[] {
  const found = new Set<string>()
  const patterns = [
    /export\s+(?:async\s+)?function\s+(\w+)/g,
    /export\s+default\s+(?:async\s+)?function\s+(\w+)/g,
    /export\s+const\s+(\w+)/g,
    /export\s+(?:interface|type|class|enum)\s+(\w+)/g,
  ]
  for (const re of patterns) {
    let m: RegExpExecArray | null
    while ((m = re.exec(content)) !== null) {
      if (m[1]) found.add(m[1])
    }
  }
  return [...found].slice(0, 10)
}

function filePathToRoute(filePath: string, root: string): RouteEntry | null {
  const rel = path.relative(root, filePath).replace(/\\/g, '/')
  const name = path.basename(filePath)

  if (!['page.tsx', 'page.ts', 'route.tsx', 'route.ts', 'layout.tsx', 'layout.ts'].includes(name)) {
    return null
  }

  const appMatch = rel.match(/^(?:src\/)?app\/(.*)$/)
  if (!appMatch) return null

  let routePath = appMatch[1]
    .replace(/(?:page|layout|route)\.(tsx?|jsx?)$/, '')
    .replace(/\([^)]+\)\//g, '') // remove route groups
    .replace(/\/$/, '') || '/'

  if (!routePath.startsWith('/')) routePath = '/' + routePath

  let method: string | undefined
  if (name.startsWith('route')) {
    try {
      const content = fs.readFileSync(filePath, 'utf-8')
      const methods = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].filter(m =>
        new RegExp(`export\\s+(?:async\\s+)?function\\s+${m}`).test(content)
      )
      method = methods.length ? methods.join(', ') : 'GET'
    } catch { method = 'GET' }
  }

  const type = name.startsWith('route') ? 'api' : name.startsWith('layout') ? 'layout' : 'page'
  return { path: routePath, file: rel, method, type }
}

// ── Walker ─────────────────────────────────────────────────────────────────

function walkDir(dir: string, out: string[] = []): string[] {
  let entries: fs.Dirent[]
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return out }

  for (const e of entries) {
    const full = path.join(dir, e.name)
    if (e.isDirectory()) {
      if (!SKIP_DIRS.has(e.name) && !e.name.startsWith('.')) {
        walkDir(full, out)
      }
    } else if (e.isFile() && !e.name.startsWith('.')) {
      const ext = path.extname(e.name).toLowerCase()
      if (!SKIP_EXTENSIONS.has(ext)) out.push(full)
    }
  }
  return out
}

// ── Indexer ────────────────────────────────────────────────────────────────

function indexProject(projectPath: string): ProjectMap {
  const root = path.resolve(projectPath)
  if (!fs.existsSync(root)) throw new Error(`Répertoire introuvable : ${root}`)

  let pkgName = path.basename(root)
  let dependencies: Record<string, string> = {}
  let framework = 'Unknown'

  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf-8'))
    pkgName = pkg.name || pkgName
    dependencies = { ...pkg.dependencies, ...pkg.devDependencies }
    const deps = dependencies

    // Framework principal
    if (deps['next'])              framework = `Next.js ${deps['next']}`
    else if (deps['nuxt'])         framework = `Nuxt ${deps['nuxt']}`
    else if (deps['@sveltejs/kit'])framework = 'SvelteKit'
    else if (deps['remix'])        framework = 'Remix'
    else if (deps['react'])        framework = `React ${deps['react']}`
    else if (deps['vue'])          framework = `Vue ${deps['vue']}`

    // Services backend détectés
    const services: string[] = []
    if (deps['@supabase/supabase-js'] || deps['@supabase/ssr']) services.push('Supabase')
    if (deps['prisma'] || deps['@prisma/client'])               services.push('Prisma')
    if (deps['drizzle-orm'])                                    services.push('Drizzle')
    if (deps['mongoose'])                                       services.push('MongoDB')
    if (deps['resend'])                                         services.push('Resend')
    if (deps['stripe'])                                         services.push('Stripe')
    if (deps['@sentry/nextjs'] || deps['@sentry/node'])        services.push('Sentry')
    if (services.length) framework += ` + ${services.join(', ')}`
  } catch { /* no package.json */ }

  const allFiles = walkDir(root)
  const fileEntries: FileEntry[] = []
  const routes: RouteEntry[] = []

  for (const filePath of allFiles) {
    let content = ''
    try {
      const stat = fs.statSync(filePath)
      if (stat.size > 100 * 1024) continue // skip files > 100KB
      content = fs.readFileSync(filePath, 'utf-8')
    } catch { continue }

    const rel = path.relative(root, filePath).replace(/\\/g, '/')
    const { type, tags } = classifyFile(rel, content)

    let exports: string[] = []
    const ext = path.extname(filePath).toLowerCase()
    if (['.ts', '.tsx', '.js', '.jsx'].includes(ext)) {
      exports = extractExports(content)
    }

    fileEntries.push({
      path: rel,
      type,
      tags,
      exports: exports.length ? exports : undefined,
      lastIndexed: new Date().toISOString(),
    })

    const route = filePathToRoute(filePath, root)
    if (route) routes.push(route)
  }

  routes.sort((a, b) => a.path.localeCompare(b.path))

  const map: ProjectMap = {
    root,
    name: pkgName,
    framework,
    indexedAt: new Date().toISOString(),
    files: fileEntries,
    dependencies,
    routes,
    summary: `${fileEntries.length} fichiers, ${routes.length} routes`,
  }

  const claudeDir = path.join(root, '.claude')
  if (!fs.existsSync(claudeDir)) fs.mkdirSync(claudeDir, { recursive: true })
  fs.writeFileSync(path.join(claudeDir, 'project_map.json'), JSON.stringify(map, null, 2), 'utf-8')

  return map
}

// ── Helpers ────────────────────────────────────────────────────────────────

function loadMap(projectPath: string): ProjectMap | null {
  try {
    return JSON.parse(fs.readFileSync(
      path.join(path.resolve(projectPath), '.claude', 'project_map.json'), 'utf-8'
    ))
  } catch { return null }
}

function loadDecisions(projectPath: string): Decision[] {
  try {
    return JSON.parse(fs.readFileSync(
      path.join(path.resolve(projectPath), '.claude', 'decisions.json'), 'utf-8'
    ))
  } catch { return [] }
}

function saveDecisions(projectPath: string, decisions: Decision[]): void {
  const claudeDir = path.join(path.resolve(projectPath), '.claude')
  if (!fs.existsSync(claudeDir)) fs.mkdirSync(claudeDir, { recursive: true })
  fs.writeFileSync(path.join(claudeDir, 'decisions.json'), JSON.stringify(decisions, null, 2), 'utf-8')
}

function searchFiles(map: ProjectMap, query: string, tag?: string): FileEntry[] {
  const q = query.toLowerCase()
  return map.files.filter(f => {
    const matchQ = !q
      || f.path.toLowerCase().includes(q)
      || f.type.includes(q)
      || f.tags.some(t => t.includes(q))
      || f.exports?.some(e => e.toLowerCase().includes(q))
    const matchT = !tag || f.tags.includes(tag.toLowerCase()) || f.type === tag
    return matchQ && matchT
  }).slice(0, 25)
}

// ── MCP Server ─────────────────────────────────────────────────────────────

const server = new Server(
  { name: 'project-memory', version: '1.0.0' },
  { capabilities: { tools: {} } }
)

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: 'index_project',
      description: "Scanne un projet et indexe sa structure dans .claude/project_map.json. À lancer une fois en début de session ou après des refactors importants.",
      inputSchema: {
        type: 'object' as const,
        properties: {
          projectPath: { type: 'string', description: 'Chemin absolu vers la racine du projet' },
        },
        required: ['projectPath'],
      },
    },
    {
      name: 'search_context',
      description: "Recherche dans l'index du projet pour trouver des fichiers pertinents par mot-clé ou tag, sans scanner tout le répertoire.",
      inputSchema: {
        type: 'object' as const,
        properties: {
          projectPath: { type: 'string' },
          query: { type: 'string', description: 'Mot-clé : nom fichier, fonction exportée, composant...' },
          tag: {
            type: 'string',
            description: 'Filtre optionnel par tag',
            enum: ['action', 'component', 'page', 'route-api', 'layout', 'type', 'migration', 'lib', 'constant', 'config', 'api', 'client', 'server', 'middleware'],
          },
        },
        required: ['projectPath', 'query'],
      },
    },
    {
      name: 'get_project_map',
      description: "Retourne le résumé de l'index : routes, stats, framework. Utile au démarrage d'une session.",
      inputSchema: {
        type: 'object' as const,
        properties: {
          projectPath: { type: 'string' },
          section: {
            type: 'string',
            enum: ['routes', 'summary', 'dependencies', 'actions'],
            description: 'Section à afficher (défaut: summary)',
          },
        },
        required: ['projectPath'],
      },
    },
    {
      name: 'add_decision',
      description: "Enregistre une décision architecturale dans .claude/decisions.json pour mémoire future.",
      inputSchema: {
        type: 'object' as const,
        properties: {
          projectPath: { type: 'string' },
          topic: { type: 'string', description: 'Sujet court ex: "Choix PDF renderer", "Auth strategy"' },
          decision: { type: 'string', description: 'La décision prise' },
          rationale: { type: 'string', description: 'Pourquoi cette décision' },
          files: { type: 'array', items: { type: 'string' }, description: 'Fichiers concernés (chemins relatifs)' },
          tags: { type: 'array', items: { type: 'string' }, description: 'Tags ex: ["pdf", "performance"]' },
        },
        required: ['projectPath', 'topic', 'decision', 'rationale'],
      },
    },
    {
      name: 'get_decisions',
      description: "Récupère le journal des décisions architecturales, avec filtres optionnels.",
      inputSchema: {
        type: 'object' as const,
        properties: {
          projectPath: { type: 'string' },
          topic: { type: 'string', description: 'Filtre par topic (optionnel)' },
          tag:   { type: 'string', description: 'Filtre par tag (optionnel)' },
        },
        required: ['projectPath'],
      },
    },
  ],
}))

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const { name, arguments: args } = req.params

  try {
    switch (name) {

      case 'index_project': {
        const { projectPath } = args as { projectPath: string }
        const map = indexProject(projectPath)
        const api   = map.routes.filter(r => r.type === 'api')
        const pages = map.routes.filter(r => r.type === 'page')
        const actions = map.files.filter(f => f.type === 'action')

        const lines = [
          `✅ **${map.name}** indexé (${map.framework})`,
          `📁 ${map.files.length} fichiers | 🗺 ${map.routes.length} routes | ⚡ ${actions.length} server actions`,
          ``,
          `**Pages (${pages.length}) :**`,
          ...pages.slice(0, 12).map(r => `  ${r.path.padEnd(35)} ${r.file}`),
          pages.length > 12 ? `  … +${pages.length - 12} autres` : null,
          ``,
          `**API Routes (${api.length}) :**`,
          ...api.map(r => `  [${(r.method ?? 'GET').padEnd(16)}] ${r.path.padEnd(30)} ${r.file}`),
          ``,
          `💾 Sauvegardé : ${projectPath}/.claude/project_map.json`,
        ].filter((l): l is string => l !== null)

        return { content: [{ type: 'text', text: lines.join('\n') }] }
      }

      case 'search_context': {
        const { projectPath, query, tag } = args as { projectPath: string; query: string; tag?: string }
        const map = loadMap(projectPath)
        if (!map) return { content: [{ type: 'text', text: "⚠️ Index introuvable. Lance `index_project` d'abord." }] }

        const results = searchFiles(map, query, tag)
        if (!results.length) {
          return { content: [{ type: 'text', text: `Aucun résultat pour "${query}"${tag ? ` [${tag}]` : ''}.` }] }
        }

        const lines = results.map(f => {
          const exp = f.exports?.length ? `  ↳ exports: ${f.exports.slice(0, 6).join(', ')}` : ''
          return `📄 **${f.path}** [${f.type}]${f.tags.length ? ` — ${f.tags.join(', ')}` : ''}\n${exp}`
        })

        return {
          content: [{
            type: 'text',
            text: `**${results.length} résultat(s) pour "${query}"${tag ? ` [tag:${tag}]` : ''} :**\n\n${lines.join('\n')}`,
          }],
        }
      }

      case 'get_project_map': {
        const { projectPath, section = 'summary' } = args as { projectPath: string; section?: string }
        const map = loadMap(projectPath)
        if (!map) return { content: [{ type: 'text', text: "⚠️ Index introuvable. Lance `index_project` d'abord." }] }

        if (section === 'routes') {
          const lines = map.routes.map(r => {
            const m = r.method ? ` [${r.method}]` : ''
            return `${r.type.toUpperCase().padEnd(8)}${m.padEnd(20)} ${r.path.padEnd(38)} ${r.file}`
          })
          return { content: [{ type: 'text', text: `**Routes (${map.routes.length}) :**\n\n\`\`\`\n${lines.join('\n')}\n\`\`\`` }] }
        }

        if (section === 'dependencies') {
          const lines = Object.entries(map.dependencies)
            .filter(([k]) => !k.startsWith('@types/'))
            .map(([k, v]) => `  ${k.padEnd(35)} ${v}`)
            .join('\n')
          return { content: [{ type: 'text', text: `**Dépendances :**\n\`\`\`\n${lines}\n\`\`\`` }] }
        }

        if (section === 'actions') {
          const actions = map.files.filter(f => f.type === 'action')
          const lines = actions.map(f => {
            const exp = f.exports?.join(', ') ?? ''
            return `  **${f.path}**\n  ↳ ${exp}`
          })
          return { content: [{ type: 'text', text: `**Server Actions (${actions.length}) :**\n\n${lines.join('\n')}` }] }
        }

        // summary
        const byType = map.files.reduce((acc, f) => {
          acc[f.type] = (acc[f.type] ?? 0) + 1; return acc
        }, {} as Record<string, number>)

        const typeLines = Object.entries(byType)
          .sort((a, b) => b[1] - a[1])
          .map(([t, n]) => `  ${t.padEnd(15)} ${n}`)
          .join('\n')

        const text = [
          `**Projet : ${map.name}** — ${map.framework}`,
          `Indexé le : ${new Date(map.indexedAt).toLocaleString('fr-FR')}`,
          ``,
          `**Fichiers par type :**`,
          typeLines,
          ``,
          `**Routes :** ${map.routes.filter(r => r.type === 'page').length} pages · ${map.routes.filter(r => r.type === 'api').length} API · ${map.routes.filter(r => r.type === 'layout').length} layouts`,
          ``,
          `💡 section: "routes" | "dependencies" | "actions" pour le détail`,
        ].join('\n')

        return { content: [{ type: 'text', text }] }
      }

      case 'add_decision': {
        const { projectPath, topic, decision, rationale, files = [], tags = [] } =
          args as { projectPath: string; topic: string; decision: string; rationale: string; files?: string[]; tags?: string[] }

        const decisions = loadDecisions(projectPath)
        const entry: Decision = {
          id: Date.now().toString(36),
          topic, decision, rationale, files, tags,
          createdAt: new Date().toISOString(),
        }
        decisions.push(entry)
        saveDecisions(projectPath, decisions)

        return {
          content: [{
            type: 'text',
            text: `✅ Décision enregistrée [${entry.id}]\n**${topic}** : ${decision}\n\n📚 Journal : ${decisions.length} décision(s) au total.`,
          }],
        }
      }

      case 'get_decisions': {
        const { projectPath, topic, tag } = args as { projectPath: string; topic?: string; tag?: string }
        let decisions = loadDecisions(projectPath)

        if (topic) decisions = decisions.filter(d => d.topic.toLowerCase().includes(topic.toLowerCase()))
        if (tag)   decisions = decisions.filter(d => d.tags.includes(tag))

        if (!decisions.length) {
          return { content: [{ type: 'text', text: 'Aucune décision enregistrée.' }] }
        }

        const blocks = decisions.map(d => [
          `### [${d.id}] ${d.topic}`,
          `**Décision :** ${d.decision}`,
          `**Pourquoi :** ${d.rationale}`,
          d.files.length ? `**Fichiers :** ${d.files.join(', ')}` : null,
          d.tags.length  ? `**Tags :** ${d.tags.join(', ')}` : null,
          `*${new Date(d.createdAt).toLocaleString('fr-FR')}*`,
        ].filter(Boolean).join('\n'))

        return { content: [{ type: 'text', text: blocks.join('\n\n---\n\n') }] }
      }

      default:
        return { content: [{ type: 'text', text: `Outil inconnu : ${name}` }], isError: true }
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return { content: [{ type: 'text', text: `❌ Erreur : ${msg}` }], isError: true }
  }
})

// ── Start ──────────────────────────────────────────────────────────────────

const transport = new StdioServerTransport()
await server.connect(transport)
console.error('[project-memory] Serveur MCP démarré')
