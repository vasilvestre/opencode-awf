// Turns a shell command into the names of what it runs: `git push`, `gh run`,
// `sync.sh`. Arguments, paths and quoted text never leave this file.

const WITH_SUBCOMMAND = new Set([
  'git', 'gh', 'glab', 'docker', 'npm', 'pnpm', 'yarn', 'composer', 'cargo', 'systemctl', 'kubectl', 'helm', 'make', 'just',
  'symfony', 'pip', 'uv', 'opencode', 'awf', 'terraform', 'upsun', 'go',
])
const TWO_WORDS = new Set(['gh', 'glab', 'docker'])
const NOISE = new Set(
  ('cd ls cat echo grep rg head tail sed awk find wc sort uniq true false test [ [[ sleep printf export set pwd jq for do done if then fi ' +
    'else elif while until xargs tr cut which tee mkdir rm cp mv chmod env date stat file diff touch read local return case esac command ' +
    'source timeout kill ps python3 node python bash sh sudo type unset trap break continue exit wait nohup pkill pgrep ln less basename ' +
    'dirname base64 sqlite3 curl seq id du df ss tree cmp md5sum sha256sum realpath readlink strings { } ( ) ! .').split(' '),
)
const PREFIX = new Set(['sudo', 'timeout', 'time', 'nohup', 'rtk', 'command', 'exec', 'env'])
const VALUE_FLAGS = new Set(['-C', '-c', '-f', '-H', '-R', '-n', '-p', '--context', '--project', '--repo', '--user'])
const WORD = /^[a-z][a-z:-]*$/

// Commands that only look. A sequence of these alone is reading, not a task.
const LOOKS = new RegExp(
  '^(git( (status|diff|log|show|branch|rev-parse|rev-list|remote|fetch|ls-files|ls-remote|ls-tree|check-ignore|merge-base|blame|config|stash))?' +
    '|(gh|glab)( (run|repo|search|auth|api|release|issue|pr|mr|ci) (view|list|diff|checks|watch|status|repos|issues|code)| api| auth.*)?' +
    '|docker( (ps|logs|images|inspect|compose (ps|logs|config)|compose))?|systemctl( (status|is-active|show|cat|list-.*))?|journalctl|ssh' +
    '|npm( (view|test|ls|outdated))?|cargo (test|check|clippy)|go( (test|vet|build))?|opencode|awf( .*)?|kubectl (get|logs|describe)|upsun|make|just)$',
)

export const looksOnly = (verb) => LOOKS.test(verb)

export function verbs(command) {
  if (typeof command !== 'string') return []
  const line = command
    .replace(/<<-?\s*['"]?(\w+)['"]?[\s\S]*?\n\s*\1(?=\n|$)/g, ' ')
    .replace(/'[^']*'|"(?:\\[\s\S]|[^"\\])*"/g, 'Q')
    .replace(/\\\n/g, ' ')
  const out = []
  for (const segment of line.split(/&&|\|\||[;|\n&]|\$\(|`/)) {
    let words = segment.trim().split(/\s+/).filter(Boolean)
    while (words.length && (/^\w+=/.test(words[0]) || PREFIX.has(words[0]) || /^\d+[smh]?$/.test(words[0]))) words = words.slice(1)
    const program = words[0]?.split('/').at(-1)
    if (!program || NOISE.has(program) || !/^[a-zA-Z][\w.-]*$/.test(program) || program === 'Q') continue
    if (!WITH_SUBCOMMAND.has(program)) {
      out.push(program)
      continue
    }
    const wanted = TWO_WORDS.has(program) ? 2 : 1
    const sub = []
    for (let i = 1; i < words.length && sub.length < wanted; i += 1) {
      if (VALUE_FLAGS.has(words[i])) i += 1
      else if (words[i].startsWith('-')) continue
      else if (WORD.test(words[i])) sub.push(words[i])
      else break
    }
    out.push([program, ...sub].join(' '))
  }
  return out
}
