// Holds one version's record on an npm registry to a closed list: every field
// of the version, and of the package around it, is either the tarball's own
// package.json with the same value or a field this file names, with the value
// it allows. A field the list does not know fails the check, so a new npm
// that starts sending something new is seen at once, not after it is public.
//
// Why: `npm publish` of a tarball path writes the publishing machine's
// absolute path into the version's public record, as _resolved and _from.
// Published from a URL, both hold that URL and nothing else; published from a
// directory, npm adds gitHead, the commit the directory was checked out at.
//
// The list was read from what the clients sent and what the registries stored:
// npm 11.20.0 and 11.21.2 against Verdaccio 6.11.3, the bodies captured on
// the way, and a version npm 10.8.1 published on registry.npmjs.org; for a
// trusted publish, a version GitHub Actions published there. A field
// outside it is added here with the npm version that sent it.
//
//   node npm-record-check.mjs --tarball FILE --from URL --publisher WHO
//        (--registry URL | --record FILE) [--policy FILE] [--wait SECONDS]
//
//   --tarball    the tarball that was published: its package.json, README,
//                integrity, file count and unpacked size are what the record
//                must say
//   --from       the URL it was published from: _resolved and _from must be
//                exactly it
//   --publisher  plevsy (by hand, the plevsy account), github-actions
//                (trusted publishing) or throwaway (a rehearsal's registry)
//   --registry   the registry to read; --record a saved copy of the package
//                document instead
//   --policy     a release policy file: the whole document is also held to
//                its names and addresses (from a private checkout only)
//   --wait       how long to wait for the version to appear (default 60)
//
// Exit 0: every field allowed. 1: a finding, each printed. 2: it could not
// be checked. The version's _resolved and _from are printed in full either way.
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { gunzipSync } from 'node:zlib'
import { isDeepStrictEqual } from 'node:util'

export const DERIVED_FROM = 'npm 10.8.1, 11.20.0 and 11.21.2; registry.npmjs.org and Verdaccio 6.11.3'
export const NPMJS = 'https://registry.npmjs.org'
const PLEVSY = { name: 'plevsy', email: 'dev@plevsy.com' }
const ACTIONS = { name: 'GitHub Actions', email: 'npm-oidc-no-reply@github.com' }

// npm's staged publishing (docs.npmjs.com/staged-publishing): staging a
// package that does not exist yet publishes a placeholder version, public,
// beside the first real one. @plevsy/sdk and @plevsy/dev have it since their
// first versions on 2026-11-30, with latest on the real version. It is
// expected, held to the shape npm gave it, and never the version checked or
// the latest. It is not unpublished (RELEASING.md).
export const STAGE = '0.0.0-stage'

// Versions that were published and withdrawn: npm keeps each one's entry in
// the package's time field, so its history shows it, though it is no longer
// in versions. Only these are allowed there, on the day they were published;
// any other version in time and not in versions is refused.
export const WITHDRAWN = {
  '@plevsy/sdk': {
    '0.3.0': {
      published: '2026-11-29',
      reason: "published from a tarball path, which wrote the publishing machine's home directory into its record as _resolved and _from; unpublished within ten minutes",
    },
  },
}
export function stageFindings(doc) {
  const out = []
  if (doc?.['dist-tags']?.latest === STAGE) out.push(`dist-tags.latest: ${STAGE}, npm's staging placeholder, is not a release`)
  const rec = doc?.versions?.[STAGE]
  if (!rec) return out
  const name = doc.name
  const shape = {
    name: (v) => v === name,
    version: (v) => v === STAGE,
    _id: (v) => v === `${name}@${STAGE}`,
    stub: (v) => v === true,
    description: (v) => v === 'Temporary package placeholder for staged publishing',
    maintainers: (v) => isDeepStrictEqual(v, [PLEVSY]),
    _npmUser: (v) => isDeepStrictEqual(v, PLEVSY),
    directories: (v) => isDeepStrictEqual(v, {}),
    dist: (v) => typeof v === 'object' && v !== null && isDeepStrictEqual(Object.keys(v).sort(), ['fileCount', 'integrity', 'shasum', 'signatures', 'tarball', 'unpackedSize']) &&
      v.tarball === `${NPMJS}/${name}/-/${name.split('/').pop()}-${STAGE}.tgz`,
  }
  for (const [k, v] of Object.entries(rec)) {
    if (!(k in shape)) out.push(`${name}@${STAGE} ${k}: not on the staging placeholder's list (${show(v)})`)
    else if (!shape[k](v)) out.push(`${name}@${STAGE} ${k}: ${show(v)} is not what npm's staging placeholder holds`)
  }
  return out
}

/** The tarball's package.json and README, its integrity, file count and unpacked size. */
export function readTarball(bytes) {
  const tar = gunzipSync(bytes)
  const files = new Map()
  let size = 0
  for (let at = 0; at + 512 <= tar.length; ) {
    const head = tar.subarray(at, at + 512)
    if (head.every((b) => b === 0)) break
    const field = (o, n) => head.subarray(o, o + n).toString('utf8').replace(/\0.*$/s, '')
    const len = parseInt(field(124, 12).trim() || '0', 8)
    const type = field(156, 1) || '0'
    const name = (field(345, 155) ? field(345, 155) + '/' : '') + field(0, 100)
    if (type === '0') {
      files.set(name, tar.subarray(at + 512, at + 512 + len))
      size += len
    }
    at += 512 + Math.ceil(len / 512) * 512
  }
  const pkg = files.get('package/package.json')
  if (!pkg) throw new Error('the tarball has no package/package.json')
  const readme = [...files.keys()].find((f) => /^package\/readme(\.[a-z]+)?$/i.test(f))
  return {
    pkg: JSON.parse(pkg.toString('utf8')),
    readme: readme ? files.get(readme).toString('utf8') : null,
    readmeFilename: readme ? readme.slice('package/'.length) : null,
    integrity: 'sha512-' + createHash('sha512').update(bytes).digest('base64'),
    shasum: createHash('sha1').update(bytes).digest('hex'),
    fileCount: files.size,
    unpackedSize: size,
  }
}

/** https://github.com/o/r for a package.json repository naming GitHub, else null. */
function repoWeb(pkg) {
  const url = typeof pkg.repository === 'string' ? pkg.repository : pkg.repository?.url
  const m = /github\.com[/:]([^/]+\/[^/#]+?)(?:\.git)?$/.exec(url ?? '')
  return m ? `https://github.com/${m[1]}` : null
}

// npm writes bin as an object of paths without a leading ./ (npm 10.8.1 did).
function npmBin(pkg) {
  const bin = typeof pkg.bin === 'string' ? { [pkg.name.split('/').pop()]: pkg.bin } : pkg.bin
  return Object.fromEntries(Object.entries(bin ?? {}).map(([k, p]) => [k, String(p).replace(/^(\.\/)+/, '')]))
}

// npm writes a person given as "Name <email> (url)" as an object (11.20.0
// and 11.21.2 did, for author).
function npmPerson(p) {
  if (typeof p !== 'string') return p
  const m = /^([^<(]*?)\s*(?:<([^>]*)>)?\s*(?:\(([^)]*)\))?\s*$/.exec(p)
  if (!m) return p
  return { name: m[1], ...(m[2] && { email: m[2] }), ...(m[3] && { url: m[3] }) }
}
const npmValue = (k, pkg) =>
  k === 'bin' ? npmBin(pkg) : k === 'author' ? npmPerson(pkg.author) : k === 'contributors' && Array.isArray(pkg.contributors) ? pkg.contributors.map(npmPerson) : undefined

const show = (v) => (v === undefined ? '(none)' : typeof v === 'string' ? v : JSON.stringify(v))
const PATH = /(^|[^A-Za-z0-9])(\/Users\/|\/home\/|[A-Za-z]:\\\\?Users\\)/

/**
 * The findings for one version of a package document: an empty list when
 * every field is allowed.
 */
export function checkRecord(doc, t, opts) {
  const { from, publisher, registry } = opts
  const { name, version } = t.pkg
  const out = []
  const bad = (where, why) => out.push(`${where}: ${why}`)
  if (version === STAGE) return [`${name}@${version}: npm's staging placeholder is not a release to check`]
  const rec = doc?.versions?.[version]
  if (!rec) return [`${name}@${version}: not in the document`]
  const npmjs = publisher !== 'throwaway'
  const web = repoWeb(t.pkg)
  const base = name.split('/').pop()

  const dist = {
    integrity: (v) => v === t.integrity,
    shasum: (v) => v === t.shasum,
    tarball: (v) => v === `${(npmjs ? NPMJS : registry).replace(/\/$/, '')}/${name}/-/${base}-${version}.tgz`,
    ...(npmjs && {
      fileCount: (v) => v === t.fileCount,
      unpackedSize: (v) => v === t.unpackedSize,
      signatures: (v) => Array.isArray(v) && v.length > 0 && v.every((s) => isDeepStrictEqual(Object.keys(s).sort(), ['keyid', 'sig']) && /^SHA256:[A-Za-z0-9+/=]+$/.test(s.keyid) && /^[A-Za-z0-9+/=]+$/.test(s.sig)),
    }),
  }
  const user = publisher === 'plevsy' ? PLEVSY : publisher === 'github-actions' ? ACTIONS : null
  // What a client sends besides package.json (every npm the list was read
  // from), then what the registry adds.
  const known = {
    _id: (v) => v === `${name}@${version}`,
    _integrity: (v) => v === t.integrity,
    _resolved: (v) => v === from,
    _from: (v) => v === from,
    _nodeVersion: (v) => typeof v === 'string' && /^\d+\.\d+\.\d+$/.test(v),
    _npmVersion: (v) => typeof v === 'string' && /^\d+\.\d+\.\d+$/.test(v),
    // npm derives bugs from repository when package.json names none: the
    // public repository's issues, which are off. Every package names
    // plevsy/plevsy's, so a derived one is refused.
    bugs: () => false,
    homepage: (v) => !('homepage' in t.pkg) && web !== null && v === `${web}#readme`,
    readme: (v) => v === t.readme,
    readmeFilename: (v) => v === t.readmeFilename,
    directories: (v) => isDeepStrictEqual(v, {}), // npm 10.8.1 sent it
    dist: (v) => {
      if (typeof v !== 'object' || v === null) return false
      let ok = true
      for (const [k, x] of Object.entries(v)) {
        if (!(k in dist)) { bad(`dist.${k}`, `not on the allowed list (${show(x)})`); ok = null }
        else if (!dist[k](x)) { bad(`dist.${k}`, `${show(x)} is not what the tarball says`); ok = null }
      }
      return ok
    },
    ...(npmjs
      ? {
          _npmUser: (v) => user !== null && isDeepStrictEqual(publisher === 'github-actions' ? { name: v?.name, email: v?.email } : v, user) &&
            (publisher !== 'github-actions' || (isDeepStrictEqual(Object.keys(v).sort(), ['email', 'name', 'trustedPublisher']) &&
              isDeepStrictEqual(Object.keys(v.trustedPublisher).sort(), ['id', 'oidcConfigId']) && v.trustedPublisher.id === 'github' &&
              /^[0-9a-f-]{36}$/.test(v.trustedPublisher.oidcConfigId))),
          maintainers: (v) => isDeepStrictEqual(v, [PLEVSY]),
          _hasShrinkwrap: (v) => v === false,
          _npmOperationalInternal: (v) => isDeepStrictEqual(Object.keys(v ?? {}).sort(), ['host', 'tmp']) &&
            v.host === 's3://npm-registry-packages-npm-production' && /^tmp\/[A-Za-z0-9._-]+_\d+\.\d+\.\d+_\d{13}_0\.\d+$/.test(v.tmp),
        }
      : { contributors: (v) => isDeepStrictEqual(v, []) }), // Verdaccio adds it
  }
  const at = `${name}@${version}`
  for (const [k, v] of Object.entries(rec)) {
    if (k in t.pkg) {
      if (!isDeepStrictEqual(v, t.pkg[k]) && !isDeepStrictEqual(v, npmValue(k, t.pkg))) bad(`${at} ${k}`, `${show(v)} is not package.json's ${show(t.pkg[k])}`)
    } else if (!(k in known)) bad(`${at} ${k}`, `not on the allowed list (${show(v)})`)
    else {
      const ok = known[k](v)
      if (ok === false) bad(`${at} ${k}`, `${show(v)} is not what is allowed here`)
    }
  }
  if (npmjs && !('_npmUser' in rec)) bad(`${at} _npmUser`, 'missing: the registry names who published')

  // The package around it, on the public registry: what it repeats from the
  // latest version, and the registry's own fields.
  if (npmjs) {
    for (const f of stageFindings(doc)) out.push(f)
    const latest = doc['dist-tags']?.latest
    if (latest !== version) bad('dist-tags.latest', `${show(latest)}, not the version checked, ${version}`)
    const top = {
      _id: (v) => v === name,
      name: (v) => v === name,
      _rev: (v) => typeof v === 'string' && /^\d+-[0-9a-f]+$/.test(v),
      'dist-tags': (v) => isDeepStrictEqual(Object.keys(v ?? {}), ['latest']),
      versions: (v) => typeof v === 'object',
      time: (v) => typeof v === 'object' && v !== null && Object.entries(v).every(([k, d]) =>
        (k === 'created' || k === 'modified' || k in doc.versions || (typeof d === 'string' && d.startsWith(WITHDRAWN[name]?.[k]?.published ?? '-'))) && !Number.isNaN(Date.parse(d))),
      maintainers: (v) => isDeepStrictEqual(v, [PLEVSY]),
      readme: (v) => typeof v === 'string' && v.trim() === (t.readme ?? '').trim(),
      readmeFilename: (v) => v === t.readmeFilename,
    }
    for (const [k, v] of Object.entries(doc)) {
      if (k in top) {
        if (!top[k](v)) bad(k, `${show(v).slice(0, 200)} is not what is allowed here`)
      } else if (k in rec && k !== '_id' && k !== 'dist' && !k.startsWith('_')) {
        if (!isDeepStrictEqual(v, rec[k])) bad(k, `${show(v)} is not the version's ${show(rec[k])}`)
      } else bad(k, `not on the allowed list (${show(v).slice(0, 200)})`)
    }
  }

  // A path to a home directory anywhere, whatever field carries it.
  const walk = (v, where) => {
    if (typeof v === 'string') { if (PATH.test(v)) bad(where, `a path to a home directory: ${v}`) }
    else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) walk(x, `${where}.${k}`)
  }
  walk(doc, name)
  return out
}

async function main(argv) {
  const args = {}
  for (let i = 0; i < argv.length; i += 2) {
    if (!argv[i].startsWith('--') || argv[i + 1] === undefined) return usage(`${argv[i]} needs a value`)
    args[argv[i].slice(2)] = argv[i + 1]
  }
  const { tarball, from, publisher, registry, record, policy } = args
  if (!tarball || !from || !publisher || !!registry === !!record) return usage('--tarball, --from, --publisher and one of --registry and --record are needed')
  if (!['plevsy', 'github-actions', 'throwaway'].includes(publisher)) return usage(`--publisher ${publisher} is plevsy, github-actions or throwaway`)
  const t = readTarball(readFileSync(tarball))
  const { name, version } = t.pkg
  const where = registry ? registry.replace(/\/$/, '') : record
  let doc = null
  if (record) doc = JSON.parse(readFileSync(record, 'utf8'))
  else {
    const until = Date.now() + Number(args.wait ?? 60) * 1000
    for (;;) {
      const r = await fetch(`${where}/${name.replace('/', '%2F')}`, { headers: { accept: 'application/json' }, cache: 'no-store' })
      if (r.ok) doc = await r.json()
      else if (r.status !== 404) return cannot(`${where} answered ${r.status} for ${name}`)
      if (doc?.versions?.[version] || Date.now() > until) break
      await new Promise((s) => setTimeout(s, 5000))
    }
  }
  const rec = doc?.versions?.[version]
  console.log(`npm-record-check: ${name}@${version} on ${where}`)
  console.log(`  _resolved: ${show(rec?._resolved)}`)
  console.log(`  _from:     ${show(rec?._from)}`)
  console.log(`  _npmUser:  ${show(rec?._npmUser)}`)
  const found = checkRecord(doc, t, { from, publisher, registry: where })
  if (policy) {
    const { loadPolicy, findings } = await import(new URL('../scripts/release-policy.mjs', import.meta.url))
    found.push(...findings(loadPolicy(policy), `${name}@${version}'s record`, JSON.stringify(doc, null, 1)))
  }
  if (found.length === 0) {
    console.log(`  every field allowed (the list: ${DERIVED_FROM})`)
    return 0
  }
  for (const f of found) console.log(`  REFUSED ${f}`)
  console.log(`npm-record-check: ${found.length} field(s) outside the allowed list (${DERIVED_FROM}).`)
  if (publisher !== 'throwaway') {
    console.log(`Read each field above. If one names a person, a path or a machine, withdraw the version now, signed in as plevsy:`)
    console.log(`  npm unpublish ${name}@${version}`)
    console.log(`npm allows it within 72 hours of the publish. Mirrors may have copied the record already. ${version} can never be published again, and unpublishing a package's only version blocks its name for 24 hours. If the field is harmless, add it to this list with the npm version that sent it.`)
  }
  return 1
}
const usage = (why) => (console.error(`npm-record-check: ${why}`), 2)
const cannot = (why) => (console.error(`npm-record-check: ${why}`), 2)

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main(process.argv.slice(2))
