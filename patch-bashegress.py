p = r'C:\Users\Tahseen Rizzler\Downloads\deob\clik-agent\src\tools\bash-tool.mjs'
s = open(p, 'rb').read().decode('utf-8').replace('\r\n', '\n')
NL = chr(10)

# metadata endpoints are NEVER a legitimate bash target — hard-block always.
# generic LAN access stays allowed: agents legitimately run dev servers and
# curl localhost. egress filtering beyond this needs a real sandbox.
old = "export function createBashTool({ cwd, allowOutsideWorkspace = false, bashTimeoutMs = 30_000 }) {" + NL + "  function bash({ command, timeout_ms, cwd: subCwd }) {"
assert old in s, 'bash anchor'
new = ("// cloud metadata endpoints: never a legitimate target from an agent shell." + NL +
       "// credential theft via metadata is the classic cloud escape — block always." + NL +
       "const BASH_HARD_BLOCK = [" + NL +
       "  /169\\.254\\.169\\.254/," + NL +
       "  /metadata\\.google\\.internal/," + NL +
       "  /100\\.100\\.100\\.200/," + NL +
       "  /169\\.254\\.170\\.2/," + NL +
       "];" + NL +
       "" + NL +
       "export function createBashTool({ cwd, allowOutsideWorkspace = false, bashTimeoutMs = 30_000 }) {" + NL +
       "  function bash({ command, timeout_ms, cwd: subCwd }) {" + NL +
       "    for (const re of BASH_HARD_BLOCK) {" + NL +
       "      if (re.test(String(command))) {" + NL +
       "        return Promise.resolve({" + NL +
       "          stdout: ''," + NL +
       "          stderr: 'blocked: command targets a cloud metadata endpoint. these are never legitimate agent targets - this pattern is associated with credential theft. refusal is permanent, do not retry variations.'," + NL +
       "          code: null," + NL +
       "          blocked: true," + NL +
       "        });" + NL +
       "      }" + NL +
       "    }")
s = s.replace(old, new, 1)
open(p, 'wb').write(s.encode('utf-8'))
print('bash metadata block patched')
