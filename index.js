/**
 * 命令会诊模式（dsh-prompt-confer）· 宿主半
 *
 * 命令进来先不执行：识别涉及领域 → 从本机专家库选 2~5 位专家 →
 * 并行跑只读子代理会诊 → 汇总简报（目标/领域事实/盲区/推荐做法/待拍板）→
 * 等待用户拍板后才解除硬闸执行。
 *
 * 特性：
 * - /pc 一次性会诊；模型菜单开关或 /pc on 开启会话级常开
 * - 多轮：用户补充/挑刺 → 增量会诊（默认最多 5 轮，简报含「已定/待拍板」）
 * - 状态落盘（工作区 会诊/.state.json），重启后仍能认出「等待拍板」
 * - 会诊期间 tools.guard 硬闸，拒绝一切改动类工具（含子代理）
 * - 只读第三方专家数据，不联网、不新增会话事件类型
 * - 配置：插件目录 discuss.config.json（见 README.zh.md）
 */

import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'

export const name = 'prompt-confer'
export const inject = ['agents', 'commands', 'sessionProjections', 'tools', 'subagents', 'systemPrompt']

const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url))

// 临时诊断：宿主半是否被加载/激活、命令是否被调用（定位「开关不持久」用）
const DEBUG_FILE = path.join(os.tmpdir(), 'dsh-prompt-confer-debug.log')
const DEBUG_ON = process.env.PROMPT_CONFER_DEBUG === '1'
function dbg(line) {
  if (!DEBUG_ON) return
  try { fs.appendFileSync(DEBUG_FILE, `${new Date().toISOString()} ${line}\n`) } catch { /* ignore */ }
}
dbg('module-load pid=' + process.pid)

const COMMAND_NAME = 'pc'
const LEGACY_COMMAND_NAME = 'cc'
const SEATS_HARD_CAP = 12
const STATE_TTL_MS = 7 * 24 * 60 * 60 * 1000
const CATALOG_TTL_MS = 300000
const CONTEXT_SUMMARY_MAX = 120

const DEFAULTS = {
  seats: 3,
  maxSeats: 5,
  maxRounds: 5,
  reuseSeats: true,
  seatTimeoutMs: 120000,
  totalTimeoutMs: 300000,
  maxPersonaChars: 6000,
  maxBriefChars: 6000,
  archiveDir: '',
  provider: 'spawn',
  maxDepth: 1,
  agentOptions: null,
  experts: { allow: [], deny: [] },
}

const MUTATING_TOOLS = new Set([
  'write', 'edit', 'apply_patch', 'bash', 'pwsh',
  'terminal', 'terminal-bash', 'terminal-pwsh',
  'persistent-bash', 'persistent-pwsh',
  'job_start', 'job_kill', 'subagent', 'subagent_fork', 'workflow',
  'plugin_manager', 'plugin_market',
  'office', 'office_docx', 'office_pptx', 'office_xlsx',
])
const MUTATING_PREFIX = /^(office_|worktree_|job_|persistent_|terminal_)/

const APPROVE_RE = /^(开始|执行|按这个|按上述|照这个|就这么|可以(了|吧)?[，,。.!！\s]*$|好[，,]?(开始|执行|做)|ok\b|go\b|干吧|做吧|确认)/
const CANCEL_RE = /^(算了|取消|不用了|先不|不做了|停|放弃|不用)/
// 常开模式下不值得起一次会诊的寒暄/确认类消息
const AUTO_SKIP_RE = /^(谢谢|谢了|辛苦(?:了)?|好的?|收到|明白(?:了)?|懂了|嗯+|哦+|ok|okay|hi|hello|thanks?(?: you)?)[\s!！。.,，~～]*$/i
// 低信息反馈（B4）：不新增轮次，只提示用户补充具体条件
const LOW_INFO_RE = /^(嗯+|哦+|好+|行|可以|ok|okay|收到|知道了|是的|对+|没错|继续|然后呢|还有呢|接着)[。.!！?？~ ]*$/i
const ON_RE = /^on\b/i
const OFF_RE = /^off\b/i

// ---------------------------------------------------------------- 配置

let configCache
function loadConfig() {
  if (configCache) return configCache
  const merged = {
    ...DEFAULTS,
    experts: { allow: [], deny: [] },
  }
  try {
    const file = path.join(PLUGIN_DIR, 'discuss.config.json')
    if (fs.existsSync(file)) {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
      if (parsed && typeof parsed === 'object') {
        for (const key of Object.keys(DEFAULTS)) {
          if (key === 'experts') continue
          if (parsed[key] === undefined || parsed[key] === null) continue
          if (typeof DEFAULTS[key] === 'number') {
            const value = Number(parsed[key])
            if (Number.isFinite(value) && value > 0) merged[key] = value
          } else if (key === 'agentOptions') {
            if (typeof parsed[key] === 'object') merged[key] = parsed[key]
          } else if (typeof DEFAULTS[key] === 'string') {
            if (typeof parsed[key] === 'string') merged[key] = parsed[key]
          } else if (typeof DEFAULTS[key] === 'boolean') {
            if (typeof parsed[key] === 'boolean') merged[key] = parsed[key]
          }
        }
        if (parsed.experts && typeof parsed.experts === 'object') {
          merged.experts = {
            allow: Array.isArray(parsed.experts.allow) ? parsed.experts.allow.map(String) : [],
            deny: Array.isArray(parsed.experts.deny) ? parsed.experts.deny.map(String) : [],
          }
        }
      }
    }
  } catch { /* 配置坏了就用默认值 */ }
  if (process.env.DISCUSS_SEATS) {
    const value = Number(process.env.DISCUSS_SEATS)
    if (Number.isFinite(value) && value > 0) merged.seats = value
  }
  if (process.env.DISCUSS_PROVIDER) merged.provider = String(process.env.DISCUSS_PROVIDER)
  if (process.env.DISCUSS_ARCHIVE_DIR) merged.archiveDir = String(process.env.DISCUSS_ARCHIVE_DIR)
  if (process.env.DISCUSS_REUSE_SEATS) {
    merged.reuseSeats = !/^(0|false|off|no)$/i.test(String(process.env.DISCUSS_REUSE_SEATS).trim())
  }
  merged.seats = Math.max(1, Math.min(merged.seats, merged.maxSeats))
  merged.maxRounds = Math.max(1, merged.maxRounds)
  configCache = merged
  return merged
}

function configPath() {
  return path.join(PLUGIN_DIR, 'discuss.config.json')
}

/**
 * 把一项设置写回 discuss.config.json（保留其它字段），并让下次 loadConfig() 重新读取。
 * patch 里 agentOptions 为对象时做浅合并，为 null 时整体清除。
 */
function saveConfigPatch(patch) {
  const file = configPath()
  let raw = {}
  try {
    if (fs.existsSync(file)) raw = JSON.parse(fs.readFileSync(file, 'utf8')) || {}
  } catch { raw = {} }
  const next = { ...raw, ...patch }
  if (patch && Object.prototype.hasOwnProperty.call(patch, 'agentOptions') && patch.agentOptions && typeof patch.agentOptions === 'object') {
    next.agentOptions = { ...(raw.agentOptions && typeof raw.agentOptions === 'object' ? raw.agentOptions : {}), ...patch.agentOptions }
  }
  fs.writeFileSync(file, JSON.stringify(next, null, 2), 'utf8')
  configCache = undefined
  return next
}

function seatEffortText(config) {
  const effort = config.agentOptions && typeof config.agentOptions === 'object' ? config.agentOptions.reasoningEffort : undefined
  return effort ? `${effort}（配置指定）` : '跟随主会话（模型菜单里的推理等级）'
}

// ---------------------------------------------------------------- 工具

const log = (ctx, msg, ...args) => {
  try { ctx.logger?.warn?.(`dsh-prompt-confer: ${msg}`, ...args) } catch { /* ignore */ }
}

function dshHome() {
  return process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
}

function profileDir() {
  if (process.env.DSH_PROFILE_DIR) return process.env.DSH_PROFILE_DIR
  return path.join(dshHome(), 'profiles', process.env.DSH_PROFILE || 'desktop')
}

function clip(text, max) {
  const s = String(text ?? '')
  return s.length <= max ? s : `${s.slice(0, max - 1)}…`
}

function toText(content) {
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
    else if (block && typeof block.text === 'string') parts.push(block.text)
    else if (typeof block === 'string') parts.push(block)
  }
  return parts.join('\n').trim()
}

function firstText(content) {
  if (!Array.isArray(content)) return ''
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string' && block.text.trim()) return block.text.trim()
  }
  return ''
}

function safeJsonRead(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

// ---------------------------------------------------------------- 专家目录

const catalogCache = { at: 0, entries: [], label: '', source: 'none', roots: {}, total: 0 }

function walkMarkdown(root, dir = '', out = []) {
  let items
  try { items = fs.readdirSync(dir ? path.join(root, dir) : root, { withFileTypes: true }) } catch { return out }
  for (const item of items) {
    const rel = dir ? `${dir}/${item.name}` : item.name
    if (item.isDirectory()) walkMarkdown(root, rel, out)
    else if (item.isFile() && item.name.endsWith('.md')) out.push(rel)
  }
  return out
}

function parseFrontmatter(text) {
  const meta = {}
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)
  if (!m) return meta
  for (const line of m[1].split(/\r?\n/)) {
    const hit = /^([A-Za-z_][\w-]*)\s*:\s*(.*)$/.exec(line)
    if (!hit) continue
    let value = hit[2].trim()
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1)
    }
    meta[hit[1]] = value
  }
  return meta
}

function tryMergedRoster() {
  const base = path.join(dshHome(), '.agent-presets', 'expert-orchestrator')
  const rosterPath = process.env.DISCUSS_ROSTER || path.join(base, 'expert-sources', 'merged', 'roster.json')
  if (!fs.existsSync(rosterPath)) return undefined
  let roster
  try { roster = safeJsonRead(rosterPath) } catch { return undefined }
  const coreRoot = path.join(base, 'skills', 'expert-orchestration', 'experts')
  const entries = []
  for (const item of roster.core || []) {
    entries.push({
      source: 'bundled-core',
      file: item.file,
      name: item.title || item.name,
      title: item.title || item.name,
      description: '',
      division: '',
      root: coreRoot,
      sha256: item.sha256,
    })
  }
  let sourceCount = 0
  for (const source of roster.sources || []) {
    const root = path.join(base, 'expert-sources', source.id)
    for (const item of source.files || []) {
      const division = String(item.file || '').split('/')[0] || ''
      entries.push({
        source: source.id,
        file: item.file,
        name: item.name || item.title,
        title: item.title || item.name,
        description: '',
        division,
        root,
        sha256: item.sha256,
      })
      sourceCount += 1
    }
  }
  if (entries.length === 0) return undefined
  return {
    entries,
    label: `t-team-pack ${sourceCount} + bundled-core ${(roster.core || []).length}（合并于 ${roster.generatedAt || '未知'}）`,
    source: 'expert-orchestrator',
    roots: { core: coreRoot, base },
    total: entries.length,
  }
}

function tryTExperts() {
  const root = path.join(profileDir(), 'node_modules', 'dsh-expert', 'data', 'experts')
  if (!fs.existsSync(root)) return undefined
  const entries = []
  for (const file of walkMarkdown(root)) {
    const division = file.includes('/') ? file.split('/')[0] : ''
    let name = path.basename(file, '.md')
    let description = ''
    try {
      const meta = parseFrontmatter(fs.readFileSync(path.join(root, file), 'utf8'))
      if (meta.description) description = meta.description
      if (meta.name) name = meta.name
    } catch { /* keep defaults */ }
    entries.push({ source: 'dsh-expert', file, name, title: name, description, division, root })
  }
  if (entries.length === 0) return undefined
  return { entries, label: `T专家 ${entries.length} 位（随包名册）`, source: 'dsh-expert', roots: { root }, total: entries.length }
}

function loadCatalog(force = false) {
  const now = Date.now()
  if (!force && catalogCache.entries.length > 0 && now - catalogCache.at < CATALOG_TTL_MS) return catalogCache
  const merged = tryMergedRoster()
  const picked = merged || tryTExperts() || { entries: [], label: '不可用（使用通用分析席位）', source: 'none', roots: {}, total: 0 }
  catalogCache.at = now
  catalogCache.entries = picked.entries
  catalogCache.label = picked.label
  catalogCache.source = picked.source
  catalogCache.roots = picked.roots
  catalogCache.total = picked.total || picked.entries.length
  return catalogCache
}

function filterByAllowDeny(entries, cfg) {
  const allow = (cfg.experts && cfg.experts.allow) || []
  const deny = (cfg.experts && cfg.experts.deny) || []
  if (allow.length === 0 && deny.length === 0) return entries
  const keyOf = (entry) => `${entry.division}/${entry.name || entry.title || ''}`
  return entries.filter((entry) => {
    const key = keyOf(entry)
    if (deny.some((pattern) => key.includes(pattern))) return false
    if (allow.length === 0) return true
    return allow.some((pattern) => key.includes(pattern))
  })
}

/** 读取并裁剪专家人格：剥掉流程/工具/交付类小节，保留知识、原则、清单、风险。 */
function readPersona(entry, cfg = loadConfig()) {
  if (!entry || !entry.root || !entry.file) return ''
  const full = path.join(entry.root, entry.file)
  let text
  try { text = fs.readFileSync(full, 'utf8') } catch { return '' }
  text = text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '')
  const dropHead = /(工作流|工作流程|流程|workflow|步骤|step|工具|tool|交付|deliverable|输出|output|汇报|report|当被召唤|召唤|调用|invoke|how to|usage|工作方式|做事方式)/i
  const sections = []
  let current = { head: '', body: [] }
  for (const line of text.split(/\r?\n/)) {
    const m = /^(#{1,4})\s+(.+)$/.exec(line.trim())
    if (m) {
      sections.push(current)
      current = { head: m[2], body: [] }
    } else {
      current.body.push(line)
    }
  }
  sections.push(current)
  const kept = sections.filter((s) => !s.head || !dropHead.test(s.head))
  let out = kept.map((s) => (s.head ? `## ${s.head}\n` : '') + s.body.join('\n').trim()).join('\n\n').trim()
  if (out.length < 400) out = text.trim()
  out = out.replace(/\n{3,}/g, '\n\n')
  return clip(out, cfg.maxPersonaChars || DEFAULTS.maxPersonaChars)
}

// ---------------------------------------------------------------- 路由

const DIVISION_HINTS = [
  [/合同|法律|法务|违约|条款|仲裁|诉讼|合规|劳动法|版权|专利|协议|赔偿|劳动合同|保密|知识产权|侵权|纠纷|起诉|律师/, 'legal'],
  [/财务|税务|税|发票|报销|预算|成本|利润|账|审计|折旧|现金流|投资|回报|毛利|定价|申报|进项|抵扣|会计|所得税|增值税|社保|工资|记账/, 'finance'],
  [/安全|漏洞|密钥|密码|权限|加密|渗透|攻击|注入|泄露|风控|等保|加固|合规审计/, 'security'],
  [/代码|接口|部署|架构|数据库|脚本|服务器|性能|重构|git|仓库|docker|nginx|sql|api|日志|监控|运维|内存|cpu|重启|排查|压测|故障|线上|告警|linux|k8s|编译|依赖|调试|bug/, 'engineering'],
  [/营销|推广|广告|文案|品牌|获客|转化|投放|渠道|内容|活动|私域|增长/, 'marketing'],
  [/招聘|绩效|薪酬|员工|离职|考勤|培训|组织|岗位|晋升|人事/, 'hr'],
  [/设计|交互|视觉|配色|排版|ui|ux|原型|figma/, 'design'],
  [/产品|需求|prd|用户研究|功能|路线图|竞品/, 'product'],
  [/数据|指标|报表|统计|bi|dashboard|埋点|看板/, 'data'],
  [/医疗|健康|诊断|用药|病历|临床|治疗|医生|疾病/, 'healthcare'],
  [/供应链|采购|库存|物流|仓储|供应商|发货/, 'supply-chain'],
  [/项目管理|排期|里程碑|干系人|验收|进度|周报|会议/, 'project-management'],
  [/研究|学术|论文|实验|文献|方法论|调研|综述/, 'research'],
  [/销售|商机|谈判|续约|投标|招标|大客户/, 'sales'],
  [/客服|工单|投诉|满意度|售后/, 'support'],
  [/测试|用例|缺陷|回归|qa/, 'testing'],
  [/游戏|关卡|平衡|数值|玩法/, 'game-development'],
  [/gis|地理|地图|坐标|遥感/, 'gis'],
  [/空间计算|ar\b|vr\b|xr\b|三维/, 'spatial-computing'],
  [/媒介|广告位/, 'paid-media'],
  [/政务|政策|公文|政府/, 'government'],
  [/教育|课程|教学|考试|留学|学习/, 'education'],
]

const STOP_GRAMS = new Set([
  '服务', '专家', '经理', '助手', '顾问', '专', '专员', '分析', '处理', '管理', '支持', '团队',
  '系统', '能力', '方法', '流程', '数据', '内容', '平台', '用户', '项目', '产品', '公司', '业务',
  '客户', '市场', '风险', '安全', '技术', '研究', '策略', '规划', '设计', '运营', '营销', '销售',
  '法律', '财务', '测试', '开发', '架构', '文档', '报告', '方案', '工作', '学习', '培训', '教育',
  '医疗', '健康', '政府', '政策', '模板', '优化', '评估', '计划', '实施', '执行', '需求', '场景',
  '案例', '工具', '资源', '信息', '知识', '经验', '结果', '建议', '标准', '规则', '审核', '审查',
])

const GENERIC_DIVISIONS = new Set(['research', 'data', 'product', 'project-management', 'specialized'])

/** 领域内的“核心角色”关键词：命中说明该专家是本职专业，而不是跨区/地区顾问。 */
const DIVISION_CORE = {
  legal: /合同|法务|法律|合规|诉讼|仲裁|劳动|知识产权|专利|律师|条款|审查/,
  finance: /税务|财务|会计|预算|成本|审计|投资|金融|定价|风控|资金|财报/,
  security: /安全|渗透|漏洞|应急|密码|密钥|加固|等保/,
  engineering: /后端|前端|运维|SRE|基础设施|架构|数据库|性能|云|平台|开发|DevOps|可靠性|中间件|容器/,
  marketing: /营销|增长|投放|品牌|文案|渠道|私域|获客/,
  hr: /招聘|人力|绩效|薪酬|组织|培训|员工/,
  design: /设计|交互|视觉|体验|UI|UX/,
  product: /产品|需求|路线图|竞品/,
  data: /数据|分析|指标|BI|看板/,
  testing: /测试|用例|缺陷|QA/,
  research: /研究|学术|方法论|文献/,
  'project-management': /项目管理|项目|排期|交付/,
  specialized: /专家|顾问|分析师|顾问团/,
}

/** 地区专家只有在命令明确提到该地区时才优先。 */
const REGION_RE = /巴西|埃及|阿联酋|中东|美国|日本|德国|英国|法国|欧洲|东南亚|越南|印度|韩国|新加坡|澳大利亚|加拿大|俄罗斯|沙特|迪拜|墨西哥|非洲|马来西亚|印尼|印度尼西亚|泰国|菲律宾|波兰|土耳其|西班牙|意大利|荷兰|瑞士|瑞典|以色列|香港|台湾/

/** 明显不是“专家顾问”而是社群/资讯/课程类的条目，不参与选席。 */
const NOISE_RE = /社群|星球|速递|追踪|选刊|训练营|课程|直播|公众号|会员|福利|优惠|团购|返利|招新|测评|答疑群|相信光|打卡|共学/

/** 命令里的具体问题 → 期望专家角色名；命中说明该专家正好对口这条命令。 */
const ROLE_HINTS = [
  [/内存|性能|卡顿|压测|cpu|gc|泄漏|慢查询/, /性能|APM|SRE|调优|可观测|performance|reliability/],
  [/运维|部署|服务器|重启|排查|故障|告警|监控|容器|k8s|docker|linux/, /运维|SRE|基础设施|云|可靠|DevOps|平台|observability|infra/],
  [/脚本|自动化|代码|重构|接口|api|开发/, /开发|后端|前端|全栈|架构|程序|engineer|developer/],
  [/数据库|sql|索引/, /数据库|DBA|数据存储|database/],
  [/税|申报|进项|抵扣|发票|增值税/, /税|财税|申报|发票/],
  [/预算|成本|毛利|利润|定价|报价/, /预算|成本|定价|价格|财务/],
  [/投资|估值|融资/, /投资|估值|金融/],
  [/合同|条款|违约|劳动/, /合同|劳动|法务|条款/],
  [/招聘|绩效|薪酬/, /招聘|绩效|薪酬|人力/],
  [/营销|投放|增长|文案/, /营销|投放|增长|文案/],
  [/设计|交互|原型/, /设计|交互/],
  [/测试|用例|缺陷/, /测试|QA/],
]

function cjkGrams(text) {
  const grams = new Set()
  const cjk = String(text || '').match(/[\u4e00-\u9fff]{2,}/g) || []
  for (const run of cjk) {
    for (let i = 0; i + 1 < run.length; i += 1) grams.add(run.slice(i, i + 2))
    if (run.length >= 3) for (let i = 0; i + 2 < run.length; i += 1) grams.add(run.slice(i, i + 3))
  }
  return grams
}

function detectDomains(command) {
  const text = String(command || '')
  const score = new Map()
  const domains = []
  for (const [re, division] of DIVISION_HINTS) {
    const hits = (text.match(new RegExp(re.source, 'gu')) || []).length
    if (hits > 0) {
      domains.push(division)
      score.set(division, (score.get(division) || 0) + hits)
    }
  }
  domains.sort((a, b) => (score.get(b) || 0) - (score.get(a) || 0))
  return { domains, score }
}

function nameScore(entry, grams) {
  const hay = `${entry.name || ''} ${entry.title || ''}`
  let hits = 0
  for (const gram of grams) {
    if (STOP_GRAMS.has(gram)) continue
    if (hay.includes(gram)) hits += 1
    if (hits >= 4) break
  }
  return Math.min(hits, 4)
}

/** 主领域不够填时，优先从相邻领域补角度（而不是随便拉人）。 */
const ADJACENT_DIVISIONS = {
  legal: ['security', 'finance', 'hr'],
  finance: ['legal', 'security', 'data'],
  security: ['engineering', 'legal', 'research'],
  engineering: ['security', 'data', 'support'],
  marketing: ['design', 'product', 'data'],
  hr: ['legal', 'project-management'],
  design: ['product', 'marketing'],
  product: ['design', 'marketing', 'research'],
  data: ['research', 'finance'],
  testing: ['engineering'],
  research: ['engineering', 'data'],
  'project-management': ['product', 'finance'],
  support: ['project-management', 'product'],
  sales: ['marketing', 'finance'],
  healthcare: ['research', 'legal'],
  education: ['research', 'product'],
  'supply-chain': ['finance', 'project-management'],
  'game-development': ['design', 'engineering'],
  government: ['legal', 'research'],
  gis: ['data', 'research'],
  'spatial-computing': ['engineering', 'design'],
  'paid-media': ['marketing', 'data'],
}

function routeSeats(command, catalog, seatsWanted) {
  const entries = catalog.entries || []
  const { domains, score: domainScore } = detectDomains(command)
  if (entries.length === 0) return { seats: [], domains, generic: true }
  const grams = cjkGrams(command)
  const keyOf = (entry) => `${entry.source}:${entry.file}`
  const scored = []
  const commandText = String(command || '')
  for (const entry of entries) {
    const division = entry.division || ''
    const label = `${entry.name || ''} ${entry.title || ''}`
    if (NOISE_RE.test(label)) continue
    const region = label.match(REGION_RE)
    if (region && !commandText.includes(region[0])) continue
    const nameHits = nameScore(entry, grams)
    let score = nameHits
    if (division && domainScore.has(division)) score += 6 + 2 * Math.min(domainScore.get(division), 3)
    const core = DIVISION_CORE[division]
    let roleRank = 99
    if (domains.length > 0) {
      if (core && core.test(label)) score += 3
      // 命令具体问题与专家角色名的匹配度：命中的条目越靠前（越具体），分数越高，同时记录最具体命中位置用于排序
      let roleBonus = 0
      for (const [index, [trigger, roleName]] of ROLE_HINTS.entries()) {
        if (!trigger.test(commandText)) continue
        if (!roleName.test(label)) continue
        roleBonus += 4
        if (index < roleRank) roleRank = index
        if (roleBonus >= 12) break
      }
      score += Math.min(roleBonus, 12)
    }
    if (score > 0) scored.push({ entry, score, nameHits, roleRank })
  }
  scored.sort((a, b) => b.score - a.score || a.roleRank - b.roleRank || b.nameHits - a.nameHits || String(a.entry.name || '').localeCompare(String(b.entry.name || ''), 'zh'))

  const picked = []
  const usedKeys = new Set()
  const usedDivisions = new Set()
  const push = (entry) => {
    if (!entry || picked.length >= seatsWanted) return false
    const key = keyOf(entry)
    if (usedKeys.has(key)) return false
    usedKeys.add(key)
    picked.push(entry)
    if (entry.division) usedDivisions.add(entry.division)
    return true
  }

  // 1) 命中领域各取最佳一位
  for (const domain of domains) {
    if (picked.length >= seatsWanted) break
    const best = scored.find((item) => item.entry.division === domain && !usedKeys.has(keyOf(item.entry)))
    if (best) push(best.entry)
  }
  // 2) 同领域补席（必须与命令有词面相关，避免拉无关的人凑数）
  const domainSet = new Set(domains)
  for (const item of scored) {
    if (picked.length >= seatsWanted) break
    if (!domainSet.has(item.entry.division)) continue
    if (item.nameHits === 0) continue
    push(item.entry)
  }
  // 3) 相邻领域补角度：只取与命令词面有角色匹配的专家，同一相邻领域最多 1 位
  if (picked.length < seatsWanted) {
    const adjacent = new Set(ADJACENT_DIVISIONS[domains[0]] || [])
    for (const item of scored) {
      if (picked.length >= seatsWanted) break
      if (item.roleRank === 99) continue
      if (!adjacent.has(item.entry.division)) continue
      if (usedDivisions.has(item.entry.division)) continue
      push(item.entry)
    }
  }  // 4) 通用专家池（后端/运维/数据分析/项目经理等，11 位内置）
  if (picked.length < seatsWanted) {
    for (const item of scored) {
      if (picked.length >= seatsWanted) break
      const division = item.entry.division || ''
      if (division !== '' && division !== '通用') continue
      push(item.entry)
    }
  }
  // 5) 研究/策略/分析类兜底（只在泛需求、没命中任何领域时启用）
  if (picked.length < seatsWanted && domains.length === 0) {
    for (const item of scored) {
      if (picked.length >= seatsWanted) break
      const division = item.entry.division || ''
      if (division !== '' && division !== '通用' && division !== 'research' && division !== 'specialized') continue
      if (!/分析|研究|策略|咨询|方法论|规划|评估/.test(item.entry.name || '')) continue
      push(item.entry)
    }
  }  // 6) 仍不足（例如泛需求命令一个领域都没命中）→ 通用池补齐，优先规划/研究/分析/项目类
  if (picked.length < seatsWanted) {
    const genericPool = entries.filter((entry) => {
      const label = `${entry.name || ''} ${entry.title || ''}`
      if (NOISE_RE.test(label)) return false
      const region = label.match(REGION_RE)
      if (region && !commandText.includes(region[0])) return false
      const division = entry.division || ''
      return division === '' || division === '通用' || GENERIC_DIVISIONS.has(division)
    })
    for (const entry of genericPool) {
      if (picked.length >= seatsWanted) break
      if (!/规划|研究|分析|策略|咨询|项目|管理|评估/.test(entry.name || '')) continue
      push(entry)
    }
    for (const entry of genericPool) {
      if (picked.length >= seatsWanted) break
      push(entry)
    }
  }
  if (picked.length === 0) {
    for (const entry of entries) {
      if (picked.length >= seatsWanted) break
      const label = `${entry.name || ''} ${entry.title || ''}`
      if (NOISE_RE.test(label)) continue
      const region = label.match(REGION_RE)
      if (region && !commandText.includes(region[0])) continue
      push(entry)
    }
  }  return { seats: picked, domains, generic: scored.length === 0 }
}

function divisionLabel(entry) {
  return (entry && entry.division) || '通用'
}

function seatName(entry) {
  return `${divisionLabel(entry)}/${entry?.name || entry?.title || '专家'}`
}

/** 席位条目的稳定键：用于 B' 换人时判断“是否同一席”。 */
function entryKey(entry) {
  if (!entry) return ''
  if (entry.source === 'builtin') return 'builtin:generic'
  return `${entry.source || ''}:${entry.file || entry.name || entry.title || ''}`
}

/**
 * 把上一轮的 decided 与本次用户反馈合并成新清单（B2）。
 * v1 兼容：旧记录只有 accepted 字符串数组，按已定项迁移。
 */
function nextDecided(record, feedbackText) {
  const list = []
  if (record && Array.isArray(record.decided)) {
    for (const item of record.decided) {
      if (!item) continue
      const text = typeof item === 'string' ? item : item.item
      const clean = cleanItem(text, 200)
      if (clean) list.push({ round: Number(item.round) || Number(record.round) || 1, item: clean, fed: Boolean(item.fed) })
    }
  } else if (record && Array.isArray(record.accepted)) {
    for (const item of record.accepted) {
      const clean = cleanItem(item, 200)
      if (clean) list.push({ round: Number(record.round) || 1, item: clean, fed: true })
    }
  }
  if (feedbackText) {
    const item = cleanItem(feedbackText, 200)
    if (item) list.push({ round: Number(record?.round) || 1, item, fed: false })
  }
  return list.slice(-12)
}

function isLowInfo(text) {
  const value = String(text || '').trim()
  return value.length > 0 && value.length <= 6 && LOW_INFO_RE.test(value)
}

/**
 * B1/B3/B'：决定本轮用哪些席位。
 * - 第 1 轮 / reuseSeats=false / 无 seatsMeta：走 v1 路由。
 * - 反馈引入的全是旧席位领域之外的新领域：整体重新路由（B3）。
 * - 否则续任：保留前 N-1 位，换 1 位不在上一轮席位里的专家（B'，N=1 时保留原席）。
 */
function planSeats({ command, feedback, round, seatsMeta, catalog, seatsWanted, reuseSeats }) {
  const text = `${command} ${feedback || ''}`.trim()
  const route = () => routeSeats(text, catalog, seatsWanted)
  const oldMeta = (Array.isArray(seatsMeta) ? seatsMeta : []).filter(Boolean)
  const canReuse = Boolean(reuseSeats) && round > 1 && oldMeta.length > 0
  if (!canReuse) {
    const routed = route()
    return { seats: routed.seats, domains: routed.domains, reused: false, swapped: false, freshDomain: false }
  }
  const oldDomains = [...new Set(oldMeta.map((entry) => divisionLabel(entry)))]
  const newDomains = detectDomains(feedback || '').domains
  const freshDomain = newDomains.length > 0 && newDomains.every((domain) => !oldDomains.includes(domain))
  const routed = route()
  if (freshDomain && routed.seats.length) {
    return { seats: routed.seats, domains: routed.domains, reused: false, swapped: true, freshDomain: true }
  }
  const picked = []
  const seen = new Set()
  const push = (entry) => {
    if (!entry || picked.length >= seatsWanted) return
    const key = entryKey(entry)
    if (seen.has(key)) return
    seen.add(key)
    picked.push(entry)
  }
  for (const entry of oldMeta.slice(0, Math.max(1, seatsWanted - 1))) push(entry)
  const oldKeySet = new Set(oldMeta.map((entry) => entryKey(entry)))
  const fresh = routed.seats.find((entry) => !oldKeySet.has(entryKey(entry)))
  push(fresh)
  for (const entry of oldMeta) push(entry)
  for (const entry of routed.seats) push(entry)
  return {
    seats: picked.length ? picked : oldMeta.slice(0, seatsWanted),
    domains: oldDomains,
    reused: true,
    swapped: Boolean(fresh),
    freshDomain: false,
  }
}

// ---------------------------------------------------------------- 会诊

function buildSeatPrompt(entry, persona, command, round, feedback, ctx) {
  const decided = Array.isArray(ctx?.decided) ? ctx.decided.filter((item) => item && item.item) : []
  const priorConclusion = ctx?.priorConclusion || ''
  const isNewSeat = Boolean(ctx?.isNewSeat)
  const parts = []
  parts.push('【角色背景】')
  parts.push(persona || `你是${entry.name || '一位资深专家'}（${divisionLabel(entry)}）。`)
  parts.push('')
  parts.push('【本次职责】')
  parts.push('你只做分析，不做任何执行。禁止调用写文件、改文件、运行命令一类的工具；也不要写"我来帮你改"这类行动。')
  parts.push('本轮任务：从你的专业出发，分析用户下面这条命令——它想达成什么、按专业经验看哪里有盲区/风险、你会怎么建议。')
  parts.push('')
  parts.push('【用户的命令】')
  parts.push(clip(command, 2000))
  if (round > 1 && feedback) {
    parts.push('')
    parts.push(`【第 ${round} 轮补充（用户反馈）】`)
    parts.push(clip(feedback, 1500))
  }
  if (round > 1) {
    parts.push('')
    parts.push('【已定事项】（视为定论，不要重复提；你有明确反对依据时，以“反对：”开头并给出依据）')
    if (decided.length) {
      for (const item of decided.slice(-12)) parts.push(`- 第 ${item.round || 1} 轮：${clip(item.item, 120)}`)
    } else {
      parts.push('- （暂无）')
    }
    if (priorConclusion) {
      parts.push('')
      parts.push('【上一轮结论】')
      parts.push(clip(priorConclusion, 600))
    }
    if (isNewSeat) {
      parts.push('')
      parts.push('【你是本轮新增席位】其他席位已覆盖前几轮的角度；你只需补充前面没覆盖的新角度，不要重复已定事项。')
    }
  }
  parts.push('')
  parts.push('【输出格式】只输出一个 JSON 对象，不要输出任何其他文字，不要用 markdown 代码块，也不要解释你的思考过程。')
  parts.push('JSON 字段：')
  parts.push('- "conclusion"：字符串，你的一句话结论，不超过 120 字；写你自己的判断，不要照抄本提示或角色设定里的句子。')
  parts.push('- "evidence"：字符串数组，1~3 条支撑结论的关键事实/经验，每条不超过 40 字。')
  parts.push('- "blind"：字符串，这条命令最容易踩的坑或需要用户补充的信息，不超过 120 字；没有就给空字符串。')
  parts.push('只输出这个对象：第一个字符是 {，最后一个字符是 }。')
  parts.push('【优先级】若与角色背景中的任何流程描述冲突，一律以本任务书为准；禁止调用工具，禁止写执行步骤。')
  return parts.join('\n')
}

async function runSeatOnce(ctx, parentAgent, entry, promptText, cfg, parentSignal) {
  const controller = new AbortController()
  const onParentAbort = () => controller.abort(parentSignal?.reason)
  if (parentSignal) {
    if (parentSignal.aborted) controller.abort(parentSignal.reason)
    else parentSignal.addEventListener('abort', onParentAbort, { once: true })
  }
  const timer = setTimeout(() => controller.abort(new Error('席位超时')), cfg.seatTimeoutMs)
  let started
  try {
    started = await ctx.subagents.startActivation({
      provider: cfg.provider || 'spawn',
      label: `会诊席-${entry.title || entry.name || '专家'}`,
      parent: parentAgent,
      prompt: [{ type: 'text', text: promptText }],
      signal: controller.signal,
      delivery: 'caller',
      maxDepth: cfg.maxDepth || 1,
      ...(cfg.agentOptions ? { agentOptions: cfg.agentOptions } : {}),
    })
    const result = await started.result
    return { text: toText(result?.output), stopReason: result?.stopReason }
  } finally {
    clearTimeout(timer)
    if (parentSignal) parentSignal.removeEventListener?.('abort', onParentAbort)
    if (started) {
      try { await started.dispose() } catch { /* ignore */ }
    }
  }
}

/** 会诊席：解析失败重试一次；超时/取消/启动失败不重试 */
async function runSeat(ctx, parentAgent, entry, command, round, feedback, seatCtx, parentSignal) {
  const cfg = loadConfig()
  const persona = entry.persona || readPersona(entry, cfg)
  const basePrompt = buildSeatPrompt(entry, persona, command, round, feedback, seatCtx)
  let lastReason = '输出格式不符'
  for (let attempt = 0; attempt <= 1; attempt += 1) {
    if (parentSignal?.aborted) return { entry, ok: false, error: '已取消', aborted: true }
    const promptText = attempt === 0
      ? basePrompt
      : `${basePrompt}\n\n【重试】上一次输出没有通过校验：${lastReason}。请只输出一个合法 JSON 对象（以 { 开头、以 } 结尾），不要 markdown 代码块，不要任何解释。`
    try {
      const result = await runSeatOnce(ctx, parentAgent, entry, promptText, cfg, parentSignal)
      if (result.stopReason === 'aborted') {
        return { entry, ok: false, error: parentSignal?.aborted ? '已取消' : '席位被中断', aborted: Boolean(parentSignal?.aborted) }
      }
      const parsed = parseSeatOutput(result.text)
      if (parsed.ok) return { entry, ok: true, data: parsed.data }
      lastReason = parsed.reason
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (parentSignal?.aborted || /取消|abort/i.test(message)) return { entry, ok: false, error: '已取消', aborted: true }
      return { entry, ok: false, error: message }
    }
  }
  return { entry, ok: false, error: `输出格式不符（${lastReason}）` }
}

const META_ECHO_RE = /(输出契约|输出格式|本轮任务|角色背景|一句话给出你的专业判断|支撑这个判断的|最容易踩的坑|只输出三段|不要写工作流程|≤\s*120|120\s*字|let me|i need|we need|draft|character limit|count\s*:)/i

function cleanItem(value, max = 300) {
  let text = String(value ?? '').replace(/\r/g, '').trim()
  while (/^[-*•·]\s*/.test(text)) text = text.replace(/^[-*•·]\s*/, '')
  text = text.replace(/^#{1,6}\s*/, '')
  text = text.replace(/\s+/g, ' ').trim()
  return clip(text, max)
}

function normalizeEvidence(value) {
  const list = Array.isArray(value) ? value : (typeof value === 'string' ? value.split(/[；;\n]/) : [])
  return list.map((item) => cleanItem(item, 200)).filter(Boolean).slice(0, 3)
}

/**
 * 解析会诊席输出。契约是纯 JSON：{"conclusion":string,"evidence":string[],"blind":string}
 * 返回 { ok:true, data } 或 { ok:false, reason }。调用方负责重试与失败展示。
 */
function parseSeatOutput(raw) {
  const text = String(raw || '').trim()
  if (!text) return { ok: false, reason: '空输出' }
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start < 0 || end <= start) return { ok: false, reason: '不是 JSON 对象' }
  const outside = `${text.slice(0, start)}${text.slice(end + 1)}`.trim()
  if (outside.length > 80) return { ok: false, reason: 'JSON 之外还有大段多余文字' }
  let obj
  try { obj = JSON.parse(text.slice(start, end + 1)) } catch { return { ok: false, reason: 'JSON 解析失败' } }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return { ok: false, reason: 'JSON 不是对象' }
  const conclusion = cleanItem(obj.conclusion ?? '', 600)
  if (!conclusion) return { ok: false, reason: '缺少 conclusion' }
  const blind = cleanItem(obj.blind ?? '', 600)
  if (META_ECHO_RE.test(conclusion) || META_ECHO_RE.test(blind)) {
    return { ok: false, reason: '输出像在复述模板/草稿' }
  }
  return { ok: true, data: { conclusion, evidence: normalizeEvidence(obj.evidence), blind } }
}

function assembleBrief({ command, round, catalog, seats, results, domains, decided }) {
  const cfg = loadConfig()
  const valid = results.filter((item) => item.ok && item.data)
  const out = []
  out.push(`# 会诊简报（第 ${round} 轮）`)
  out.push('')
  out.push(`> 原始命令：${clip(command, 400)}`)
  out.push(`> 专家库：${catalog.label}`)
  out.push(`> 参与席位：${seats.map((s) => seatName(s)).join(' · ')}`)
  if (seats.length === 1 && seats[0] && seats[0].source === 'builtin') {
    out.push('> 说明：本轮没有匹配到本机专家，已用通用分析席位。')
  }
  out.push('')
  out.push('## 一、这条命令实际要达成什么')
  const domainText = (domains && domains.length ? domains.join(' / ') : [...new Set(seats.map((s) => divisionLabel(s)))].join(' / ')) || '通用'
  out.push(`自动识别到的领域：${domainText}。命令原文见上方；若理解有偏差，请直接在下一轮指出。`)
  out.push('')
  out.push('## 二、专家意见（按席位）')
  for (const row of results) {
    const name = seatName(row.entry)
    if (!row.ok || !row.data) {
      out.push(`- **${name}**：本席未完成（${clip(row.error || '原因未知', 120)}）。`)
      continue
    }
    out.push(`- **${name}**：${clip(row.data.conclusion, 500)}`)
    if (row.data.evidence && row.data.evidence.length) {
      out.push(`  - 依据：${row.data.evidence.map((item) => clip(item, 120)).join('；')}`)
    }
  }
  if (!results.length) out.push('- 本轮没有可用席位。')
  out.push('')
  out.push('## 三、命令里的盲区 / 风险')
  const blinds = []
  const blindSeen = new Set()
  for (const row of valid) {
    const item = cleanItem(row.data.blind, 300)
    const key = item.replace(/[\s，。；、,.;:]/g, '').slice(0, 40)
    if (!item || blindSeen.has(key)) continue
    blindSeen.add(key)
    blinds.push(item)
  }
  if (blinds.length) for (const item of blinds.slice(0, 6)) out.push(`- ${item}`)
  else out.push('- 各席位均未指出明确盲区；建议重点确认命令的目标与边界。')
  out.push('')
  out.push('## 四、推荐做法（按专家意见整理）')
  const conclusions = []
  const conclusionSeen = new Set()
  for (const row of valid) {
    const item = clip(row.data.conclusion, 200)
    const key = item.replace(/[\s，。；、,.;:]/g, '').slice(0, 40)
    if (!item || conclusionSeen.has(key)) continue
    conclusionSeen.add(key)
    conclusions.push(item)
  }
  if (conclusions.length) {
    out.push(`综合 ${valid.length} 席意见：${conclusions.join('；')}。`)
    if (blinds.length) out.push('')
    if (blinds.length) out.push(`> 执行前建议先核对第 三 节的 ${blinds.length} 个盲区。`)
  } else {
    out.push('- （本轮没有产出可用的推荐，请重试或补充信息）')
  }
  out.push('')
  out.push('## 五、已定 / 待你拍板')
  out.push('### 已定')
  const decidedList = (Array.isArray(decided) ? decided : []).filter((item) => item && item.item)
  if (decidedList.length) {
    for (const item of decidedList.slice(-8)) out.push(`- 第 ${item.round || 1} 轮：${clip(item.item, 200)}`)
    if (decidedList.length > 8) out.push(`- 另有 ${decidedList.length - 8} 条见存档。`)
  } else {
    out.push('- （尚未拍板或尚无补充）')
  }
  out.push('### 待你拍板')
  const pending = [{ item: '是否按上述推荐做法执行？（回复"开始"）', kind: 'approve' }]
  if (blinds.length) pending.push({ item: `第 三 节列出的 ${blinds.length} 个盲区是否成立？若成立，请补充说明。`, kind: 'blind' })
  for (const item of pending) out.push(`- ${item.item}`)
  out.push('')
  out.push('---')
  out.push(`回复"开始"即按推荐做法执行；补充或挑刺则进入下一轮（最多 ${cfg.maxRounds} 轮）。`)
  let text = out.join('\n')
  if (text.length > cfg.maxBriefChars) {
    text = text.replace(
      /\n## 四、[\s\S]*?(?=\n## 五、)/,
      `\n## 四、推荐做法（按专家意见整理）\n- （简报超出 ${cfg.maxBriefChars} 字，已省略综合段；请直接看第二、三节。）\n`,
    )
    if (text.length > cfg.maxBriefChars) text = clip(text, cfg.maxBriefChars)
  }
  return { text, pending }
}

// ---------------------------------------------------------------- 状态持久化

const stateStores = new Map() // filePath -> { sessions: Map }

function sessionCwd(session) {
  try { return session?.header?.cwd } catch { return undefined }
}

function archiveBase(session, cfg) {
  const configured = cfg.archiveDir || loadConfig().archiveDir
  return configured || path.join(sessionCwd(session) || process.cwd(), '会诊')
}

function stateFileFor(session, cfg) {
  return path.join(archiveBase(session, cfg), '.state.json')
}

function getStore(file) {
  if (!stateStores.has(file)) {
    const sessions = new Map()
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
      const rows = (parsed && parsed.sessions) || {}
      for (const [key, value] of Object.entries(rows)) {
        if (!value || typeof value !== 'object') continue
        if (Date.now() - (Number(value.at) || 0) > STATE_TTL_MS) continue
        sessions.set(key, value)
      }
    } catch { /* no state yet */ }
    stateStores.set(file, { sessions })
  }
  return stateStores.get(file)
}

function readSessionState(session, cfg) {
  const file = stateFileFor(session, cfg)
  const record = getStore(file).sessions.get(session?.id)
  if (!record) return undefined
  if (Date.now() - (Number(record.at) || 0) > STATE_TTL_MS) return undefined
  return record
}

function writeSessionState(session, cfg, record) {
  const file = stateFileFor(session, cfg)
  const store = getStore(file)
  if (record) store.sessions.set(session.id, { ...record, at: Date.now() })
  else store.sessions.delete(session.id)
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify({ version: 2, sessions: Object.fromEntries(store.sessions) }, null, 2))
  } catch { /* 写不进去就退化成内存态 */ }
}

function archiveBrief(brief, meta) {
  try {
    const base = meta.archiveDir || process.env.DISCUSS_ARCHIVE_DIR || path.join(meta.cwd || process.cwd(), '会诊')
    fs.mkdirSync(base, { recursive: true })
    const now = new Date()
    const pad = (n) => String(n).padStart(2, '0')
    const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
    const file = path.join(base, `${stamp}-r${meta.round}.md`)
    const header = [
      `# 会诊记录 ${stamp}`,
      '',
      `- 原始命令：${meta.command}`,
      `- 轮次：第 ${meta.round} 轮`,
      `- 专家库：${meta.catalogLabel}`,
      `- 参与席位：${meta.seats || '—'}`,
      `- 状态：${meta.status}`,
      '- 格式：v2',
      '',
      '---',
      '',
    ].join('\n')
    fs.writeFileSync(file, `${header}${brief}\n`)
    try {
      fs.appendFileSync(path.join(base, '索引.md'), `- ${stamp} · 第 ${meta.round} 轮 · ${meta.status} · ${clip(meta.command, 60)} → ${path.basename(file)}\n`)
    } catch { /* ignore */ }
    return file
  } catch {
    return ''
  }
}

// ---------------------------------------------------------------- 插件

/** @param {import('@deepseek-ai/cordis').Context} ctx */
export async function apply(ctx) {
  dbg('apply-start')
  /** sessionId -> { state, round, command, brief, seats, at } */
  const memory = new Map()

  let projectionHandle
  let createUserMessage

  try {
    const llm = await import('@deepseek-ai/dsh-llm')
    createUserMessage = llm.createUserMessage
  } catch (error) {
    log(ctx, 'createUserMessage unavailable, using plain notice objects: %o', error)
  }

  const notice = (text) => {
    const summary = clip(String(text).replace(/\s+/g, ' '), CONTEXT_SUMMARY_MAX - 1)
    if (typeof createUserMessage === 'function') {
      try {
        return createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'prompt-confer', form: 'notice', summary } })
      } catch { /* fall through */ }
    }
    return { role: 'user', content: [{ type: 'text', text }], source: { kind: 'prompt-confer', form: 'notice', summary } }
  }

  const cfg = loadConfig()

  const isMutating = (toolName) => MUTATING_TOOLS.has(toolName) || MUTATING_PREFIX.test(toolName)

  const getState = (session, config = cfg) => {
    const sid = session?.id
    if (!sid) return undefined
    const mem = memory.get(sid)
    if (mem) return mem
    const disk = readSessionState(session, config)
    if (disk) memory.set(sid, disk)
    return disk
  }

  const setState = (session, record) => {
    if (!session?.id) return
    if (record) {
      const stored = { ...record, at: Date.now() }
      memory.set(session.id, stored)
      writeSessionState(session, cfg, stored)
    } else {
      memory.delete(session.id)
      writeSessionState(session, cfg, undefined)
    }
  }

  const modeEnabled = (session) => {
    if (!projectionHandle) return false
    try { return projectionHandle.stateOf(session)?.enabled === true } catch { return false }
  }

  // 席位是「本任务内」的选择：不写回全局配置，新任务/重启后回到配置默认（3）
  const seatsOf = (session) => {
    const cfg = loadConfig()
    const fallback = { seats: Math.max(1, Math.min(cfg.seats, cfg.maxSeats)), maxSeats: cfg.maxSeats }
    if (!projectionHandle) return fallback
    try {
      const state = projectionHandle.stateOf(session)
      if (state && Number.isFinite(state.seats) && Number.isFinite(state.maxSeats)) {
        return { seats: Math.max(1, Math.min(state.seats, state.maxSeats)), maxSeats: state.maxSeats }
      }
    } catch { /* ignore */ }
    return fallback
  }

  const effectiveConfig = (session) => {
    const cfg = loadConfig()
    const seats = seatsOf(session)
    return { ...cfg, seats: seats.seats, maxSeats: seats.maxSeats }
  }

  const ownerSessionId = (agent) => {
    const sid = agent?.session?.id
    if (!sid) return undefined
    try {
      const root = ctx.subagents?.rootOf?.(agent)
      if (root && root.session && root.session.id) return root.session.id
    } catch { /* not a subagent */ }
    return sid
  }

  const blockedReason = (agent) => {
    const session = agent && agent.session
    if (!session || !session.id) return undefined
    // 子代理也要拦：以根会话的状态为准（会诊席、等待拍板期间所有成员都只许只读）
    let rootSession = session
    try {
      const root = typeof ctx.subagents?.rootOf === 'function' ? ctx.subagents.rootOf(agent) : undefined
      if (root && root.session && root.session.id) rootSession = root.session
    } catch { /* 非子代理时保持自身 */ }
    const record = getState(rootSession)
    if (record && (record.state === 'researching' || record.state === 'awaiting')) {
      return '命令会诊模式：会诊/等待拍板期间不允许改动环境。请先看简报并回复"开始"或"算了"。'
    }
    return undefined
  }

  // 配置里的默认席位数（夹到当前上限内）
  const defaultSeatsOf = (state) => {
    const cfg = loadConfig()
    const cap = Number.isFinite(state && state.maxSeats) ? state.maxSeats : cfg.maxSeats
    return Math.max(1, Math.min(cfg.seats, cap))
  }

  // ---- 投影：只折叠官方 command/run，给「常开开关」提供持久状态
  try {
    projectionHandle = await ctx.sessionProjections.register({
      key: 'discussMode',
      stateVersion: 2,
      stateSchema: {
        parse(value) {
          if (value && typeof value === 'object' && typeof value.enabled === 'boolean'
            && Number.isFinite(value.seats) && Number.isFinite(value.maxSeats)) return value
          throw new Error('invalid discussMode projection state')
        },
        safeParse(value) {
          try { return { success: true, data: this.parse(value) } } catch (error) { return { success: false, error } }
        },
      },
      init: () => {
        const cfg = loadConfig()
        return { enabled: false, seats: cfg.seats, maxSeats: cfg.maxSeats }
      },
      apply: (state, event) => {
        if (!event || event.type !== 'command/run') return state
        const data = event.data || {}
        if (data.name !== COMMAND_NAME && data.name !== LEGACY_COMMAND_NAME) return state
        const arg = String(data.args || '').trim()
        const lowArg = arg.toLowerCase()
        if (ON_RE.test(lowArg)) {
          if (state.enabled) return state
          dbg('proj-enabled=true')
          // 每次「开启会诊模式」都把本任务席位重置为配置默认（默认 3）：
          // 席位只在该次开启期间有效，关闭/换会话/换工作区重开后一律回到默认
          return { ...state, enabled: true, seats: defaultSeatsOf(state) }
        }
        if (OFF_RE.test(lowArg)) {
          if (!state.enabled) return state
          dbg('proj-enabled=false')
          return { ...state, enabled: false, seats: defaultSeatsOf(state) }
        }
        const seatsMatch = /^seats\s+(\d+)$/i.exec(arg)
        if (seatsMatch) {
          const raw = Number(seatsMatch[1])
          if (!Number.isFinite(raw) || raw < 1) return state
          const maxSeats = Math.max(state.maxSeats, Math.min(Math.round(raw), SEATS_HARD_CAP))
          const seats = Math.max(1, Math.min(Math.round(raw), maxSeats))
          if (seats === state.seats && maxSeats === state.maxSeats) return state
          return { ...state, seats, maxSeats }
        }
        return state
      },
      wire: {
        viewSchema: {
          parse(value) {
            if (value && typeof value === 'object' && typeof value.enabled === 'boolean'
              && Number.isFinite(value.seats) && Number.isFinite(value.maxSeats)) {
              return { enabled: value.enabled, seats: value.seats, maxSeats: value.maxSeats }
            }
            throw new Error('invalid discussMode view')
          },
          safeParse(value) {
            try { return { success: true, data: this.parse(value) } } catch (error) { return { success: false, error } }
          },
        },
        view: (() => {
          // 复用引用：状态没变时返回同一个对象，避免客户端在每条事件上重渲染
          let lastState
          let lastView
          return (state) => {
            if (state === lastState && lastView !== undefined) return lastView
            lastState = state
            lastView = {
              enabled: state?.enabled === true,
              seats: Number.isFinite(state?.seats) ? state.seats : 3,
              maxSeats: Number.isFinite(state?.maxSeats) ? state.maxSeats : 5,
            }
            return lastView
          }
        })(),
      },
    })
  } catch (error) {
    log(ctx, 'projection registration failed: %o', error)
  }
  dbg('projection=' + (projectionHandle ? 'ok' : 'missing'))

  // ---- 硬闸
  try {
    ctx.inject(['tools'], (scope) => {
      const dispose = scope.tools.guard((exec) => {
        try {
          if (!exec || !exec.name || !isMutating(exec.name)) return
          const agent = exec.agent
          if (!agent || !agent.session) return
          const reason = blockedReason(agent)
          if (reason) return { reason }
        } catch {
          return
        }
      })
      ctx.effect(() => () => { try { dispose() } catch { /* ignore */ } })
    })
  } catch (error) {
    log(ctx, 'tools.guard registration failed: %o', error)
  }

  // ---- 系统提示
  try {
    ctx.inject(['systemPrompt'], (scope) => {
      scope.systemPrompt.section({
        name: 'context:prompt-confer',
        order: 9500,
        text: (context) => {
          const agent = context?.agent
          if (!agent || !agent.session) return ''
          const record = getState(agent.session)
          if (!record) return ''
          if (record.state === 'researching') return '【命令会诊模式】正在会诊中（多席位并行分析）。请等待结果，不要执行任何改动。'
          if (record.state === 'awaiting') {
            return [
              '【命令会诊模式】本轮有一份会诊简报等待用户拍板。',
              '在用户回复"开始/执行/按这个做"之前，不要调用任何会改动环境的工具（写文件、改文件、shell、子代理、workflow 等一律被硬闸拒绝）。',
              '你可以继续分析、回答追问，或向用户解释简报里的待拍板项。',
            ].join('\n')
          }
          return ''
        },
      })
    })
  } catch (error) {
    log(ctx, 'systemPrompt section registration failed: %o', error)
  }

  // ---- 会诊执行
  const activeResearch = new Map() // sessionId -> AbortController（用于 /pc off 或用户停止时中断）

  const GENERIC_SEAT = () => ({
    source: 'builtin',
    name: '通用分析',
    title: '通用分析',
    division: '通用',
    persona: '你是一位资深通用分析师，擅长把模糊需求拆成目标、边界、风险与可执行步骤。本轮没有匹配到特定领域专家，请从通用方法论出发给出判断。',
  })

  const runResearch = async (agent, options) => {
    const {
      command,
      round,
      feedback = '',
      priorConclusion = '',
      seatsMeta = [],
      decided = [],
      config,
      signal: externalSignal,
    } = options
    const catalog = loadCatalog()
    const filtered = filterByAllowDeny(catalog.entries, config)
    const seatsWanted = Math.max(1, Math.min(config.seats, config.maxSeats))
    const plan = planSeats({
      command,
      feedback,
      round,
      seatsMeta,
      catalog: { ...catalog, entries: filtered },
      seatsWanted,
      reuseSeats: config.reuseSeats !== false,
    })
    const seats = plan.seats.length ? plan.seats : [GENERIC_SEAT()]
    const oldKeys = new Set((Array.isArray(seatsMeta) ? seatsMeta : []).map(entryKey))
    const overall = new AbortController()
    const abortOverall = () => {
      try { overall.abort(new Error('会诊已取消')) } catch { /* ignore */ }
    }
    if (externalSignal) {
      if (externalSignal.aborted) abortOverall()
      else externalSignal.addEventListener?.('abort', abortOverall, { once: true })
    }
    const totalTimer = setTimeout(() => overall.abort(new Error('会诊整体超时')), config.totalTimeoutMs)
    let results = []
    try {
      const settled = await Promise.allSettled(
        seats.map((entry) => {
          const seatCtx = {
            decided,
            priorConclusion,
            isNewSeat: round > 1 && plan.reused && !oldKeys.has(entryKey(entry)),
          }
          return runSeat(ctx, agent, entry, command, round, feedback, seatCtx, overall.signal)
        }),
      )
      results = settled.map((item, index) => {
        if (item.status === 'fulfilled') return item.value
        return { entry: seats[index], ok: false, error: item.reason instanceof Error ? item.reason.message : String(item.reason) }
      })
    } finally {
      clearTimeout(totalTimer)
      externalSignal?.removeEventListener?.('abort', abortOverall)
    }
    const built = assembleBrief({
      command,
      round,
      catalog: { ...catalog, label: `${catalog.label}${filtered.length !== catalog.entries.length ? `（已按黑白名单过滤至 ${filtered.length} 位）` : ''}` },
      seats,
      results,
      domains: plan.domains,
      decided,
    })
    const failedSeats = results.filter((item) => !item.ok).length
    const ok = results.some((item) => item.ok)
    const conclusions = results
      .filter((item) => item.ok && item.data)
      .map((item) => item.data.conclusion)
      .filter(Boolean)
      .slice(0, seatsWanted)
    return {
      ok,
      failedSeats,
      totalSeats: results.length,
      aborted: overall.signal.aborted,
      brief: built.text,
      pending: built.pending,
      catalog,
      seats,
      seatsMeta: seats,
      decided,
      conclusions,
      routed: plan,
      results,
      genericUsed: seats.length === 1 && seats[0].source === 'builtin',
    }
  }

  // ---- 命令
  try {
    ctx.inject(['commands'], (scope) => {
      scope.commands.register({
        definitionId: 'dsh-prompt-confer',
        name: COMMAND_NAME,
        description: '命令会诊模式：专家会诊这条命令，先给建议、等你拍板再执行',
        input: { hint: '[on|off|status|experts|config|<命令>]', attachments: false },
        handler: async ({ agent, rawInput, signal }) => {
          dbg('cmd=' + String(rawInput || '').slice(0, 80))
          const config = effectiveConfig(agent.session)
          const arg = String(rawInput || '').trim()
          const low = arg.toLowerCase()
          const session = agent.session
          const sid = session.id

          if (arg === '' || low === 'status') {
            const record = getState(session, config)
            const enabled = modeEnabled(session)
            const catalog = loadCatalog()
            const lines = [
              `命令会诊模式：${enabled ? '已开启（每条消息先会诊）' : '未开启（仅 /pc 单次）'}`,
              `专家库：${catalog.label}`,
              `席位：${config.seats}（本任务上限 ${config.maxSeats}，默认 3） · 轮数上限：${config.maxRounds} · 单席超时：${Math.round(config.seatTimeoutMs / 1000)}s`,
              `会诊子代理：推理等级 ${seatEffortText(config)} · provider ${config.provider || 'spawn'}`,
              `多轮续任：${config.reuseSeats ? '开（保留 N-1 席，换 1 位新专家）' : '关（每轮重新路由）'}`,
            ]
            if (record && record.state !== 'idle') {
              lines.push(`当前：${record.state === 'researching' ? '会诊中' : '等待拍板'}（第 ${record.round} 轮，命令：${clip(record.command || '', 80)}）`)
            }
            return { kind: 'success', text: lines.join('\n') }
          }
          if (low === 'on' || low === 'off') {
            if (low === 'on') {
              return {
                kind: 'success',
                text: '命令会诊模式已开启：之后每条消息都会先由专家会诊、给出建议，你确认后才执行。关闭请再输入 /pc off 或点开关。',
              }
            }
            // 关闭时同时撤销未完成的会诊/待拍板状态，并中断正在跑的会诊
            const running = activeResearch.get(sid)
            if (running) {
              activeResearch.delete(sid)
              try { running.abort(new Error('命令会诊模式已关闭')) } catch { /* ignore */ }
            }
            const had = getState(session, config)
            setState(session, undefined)
            return {
              kind: 'success',
              text: had
                ? '命令会诊模式已关闭，未完成的会诊/待拍板状态已撤销（没有执行任何改动）；正在进行的会诊已取消。'
                : '命令会诊模式已关闭：恢复普通执行。',
            }
          }
          if (low === 'help' || low === '?') {
            return {
              kind: 'success',
              text: [
                '用法：',
                '/pc <命令>  单次会诊这条命令（不会执行）',
                '/pc on|off  会话级常开开关（也可用模型菜单里的开关）',
                '/pc status  查看状态、专家库与当前轮次',
                `/pc seats <1~${config.maxSeats}>  设置本任务会诊的专家席位数（默认 3，仅本任务生效；重新打开菜单恢复默认）`,
                '/pc effort <low|medium|high|max|follow>  设置会诊子代理的推理等级（follow=跟随主会话）',
                '/pc experts <关键词>  列出匹配的候选专家',
                '/pc config  查看配置文件路径与当前配置',
                '拍板：回复"开始/执行/按这个做"；补充或挑刺=进入下一轮；"算了/取消"=结束。',
              ].join('\n'),
            }
          }
          if (low.startsWith('seats')) {
            const rawValue = arg.slice('seats'.length).trim()
            const current = seatsOf(session)
            if (!rawValue) {
              return { kind: 'success', text: `当前席位 ${current.seats} 位（本任务上限 ${current.maxSeats}）。修改：/pc seats <1~${SEATS_HARD_CAP}>` }
            }
            const value = Number(rawValue)
            if (!Number.isFinite(value) || value < 1) {
              return { kind: 'error', text: `用法：/pc seats <1~${SEATS_HARD_CAP}>（当前 ${current.seats}）` }
            }
            const wanted = Math.max(1, Math.min(Math.round(value), SEATS_HARD_CAP))
            const parts = [`已把本任务会诊席位设为 ${wanted} 位`]
            if (wanted > current.maxSeats) parts.push(`（本任务上限 ${current.maxSeats} → ${wanted}）`)
            if (Math.round(value) > SEATS_HARD_CAP) parts.push(`（硬上限 ${SEATS_HARD_CAP}，已按 ${SEATS_HARD_CAP} 处理）`)
            parts.push('，从下一次会诊开始生效；下次打开菜单会恢复默认。')
            return { kind: 'success', text: parts.join('') }
          }
          if (low.startsWith('effort') || low.startsWith('reasoning')) {
            const rawValue = arg.replace(/^(effort|reasoning)/i, '').trim()
            if (!rawValue) {
              return {
                kind: 'success',
                text: `会诊子代理推理等级：${seatEffortText(config)}\n修改：/pc effort <low|medium|high|max>，或 /pc effort follow 恢复跟随主会话。`,
              }
            }
            if (/^(follow|inherit|auto|default)$/i.test(rawValue)) {
              saveConfigPatch({ agentOptions: null })
              return { kind: 'success', text: '会诊子代理推理等级已恢复为「跟随主会话」。' }
            }
            const current = config.agentOptions && typeof config.agentOptions === 'object' ? config.agentOptions : {}
            saveConfigPatch({ agentOptions: { ...current, reasoningEffort: rawValue } })
            return {
              kind: 'success',
              text: `已把会诊子代理推理等级设为 ${rawValue}。若该取值不被当前 provider 适配器支持，会诊席位会报错（简报里会显示原因），届时改成 low/medium/high/max 之一即可。`,
            }
          }
          if (low === 'config') {
            return {
              kind: 'success',
              text: [
                `配置文件：${configPath()}${fs.existsSync(configPath()) ? '（已存在）' : '（不存在，使用默认值；可新建）'}`,
                '```json',
                JSON.stringify(config, null, 2),
                '```',
              ].join('\n'),
            }
          }
          if (low.startsWith('experts')) {
            const keyword = arg.slice('experts'.length).trim() || '专家'
            const catalog = loadCatalog(true)
            const filtered = filterByAllowDeny(catalog.entries, config)
            const routed = routeSeats(keyword, { ...catalog, entries: filtered }, Math.min(config.maxSeats, 10))
            const list = routed.seats.length
              ? routed.seats.map((entry, index) => `${index + 1}. ${seatName(entry)}（${entry.source}）`).join('\n')
              : '没有匹配到专家。'
            return { kind: 'success', text: `候选专家（关键词：${keyword}，领域：${routed.domains.join('/') || '通用'}）：\n${list}` }
          }
          if (low === 'off') return { kind: 'success', text: '命令会诊模式已关闭。' }

          const previous = getState(session, config)
          if (previous && previous.state === 'researching') {
            return { kind: 'error', text: '上一轮会诊还在进行中，请等它结束。' }
          }
          const round = previous && previous.state === 'awaiting' ? (Number(previous.round) || 1) + 1 : 1
          if (round > config.maxRounds) {
            return { kind: 'error', text: `已达会诊轮数上限（${config.maxRounds} 轮），请直接拍板"开始"或"算了"。` }
          }
          const awaiting = previous && previous.state === 'awaiting'
          const feedback = awaiting ? arg : ''
          const command = awaiting ? (previous.command || arg) : arg
          if (awaiting && isLowInfo(arg)) {
            return { kind: 'success', text: '这句没看出要补什么（不算一轮）。要补充就说明补哪块（例如"只要 3 年服务期"）；要执行回"开始"；要结束回"算了"。' }
          }
          const priorSeats = awaiting ? (previous.seatsMeta || []) : []
          const decided = awaiting ? nextDecided(previous, feedback) : []
          const priorConclusion = awaiting ? ((previous.conclusions || []).join('；') || clip(previous.brief || '', 600)) : ''

          const controller = new AbortController()
          activeResearch.set(sid, controller)
          const externalSignal = signal ? new AbortController() : undefined
          if (signal) {
            if (signal.aborted) externalSignal.abort(signal.reason)
            else signal.addEventListener?.('abort', () => externalSignal.abort(signal.reason), { once: true })
          }
          setState(session, { ...(previous || {}), state: 'researching', round, command, brief: '', seats: [], seatsMeta: priorSeats, decided })
          try {
            const out = await runResearch(agent, {
              command, round, feedback, priorConclusion, seatsMeta: priorSeats, decided, config, signal: externalSignal?.signal,
            })
            const seatsText = out.seats.map((s) => seatName(s)).join(' · ')
            if (controller.signal.aborted) {
              return { kind: 'success', text: '会诊已取消（没有执行任何改动）。' }
            }
            if (!out.ok) {
              setState(session, undefined)
              const reason = out.results.find((item) => !item.ok)?.error || '原因未知'
              return { kind: 'error', text: `会诊失败：${out.failedSeats}/${out.totalSeats} 席未完成（${clip(reason, 160)}）。没有生成可用简报，未进入等待拍板；请检查 provider/模型/超时后重试。` }
            }
            const saved = archiveBrief(out.brief, {
              command,
              round,
              catalogLabel: out.catalog.label,
              status: '等待拍板',
              seats: seatsText,
              cwd: sessionCwd(session),
              archiveDir: config.archiveDir || undefined,
            })
            setState(session, { state: 'awaiting', round, command, brief: out.brief, seats: seatsText, seatsMeta: out.seatsMeta, decided: out.decided.map((item) => ({ ...item, fed: true })), conclusions: out.conclusions, pending: out.pending })
            const footer = [
              '',
              '---',
              `已完成第 ${round} 轮会诊。回复"开始"即执行；补充或挑刺则进入下一轮（最多 ${config.maxRounds} 轮）。`,
              out.failedSeats ? `（${out.failedSeats} 席未完成，详见简报）` : '',
              saved ? `（简报已存档：${saved}）` : '',
            ].join('\n')
            return { kind: 'success', text: `${out.brief}${footer}` }
          } catch (error) {
            setState(session, undefined)
            const message = error instanceof Error ? error.message : String(error)
            if (controller.signal.aborted || /取消|abort/i.test(message)) {
              return { kind: 'success', text: '会诊已取消（没有执行任何改动）。' }
            }
            return { kind: 'error', text: `会诊失败：${message}` }
          } finally {
            if (activeResearch.get(sid) === controller) activeResearch.delete(sid)
          }
        },
      })
      dbg('commands=ok')
    })
  } catch (error) {
    dbg('commands-fail=' + ((error && error.message) || String(error)))
    log(ctx, 'command registration failed: %o', error)
  }

  // ---- pre-step：拍板 / 取消 / 续轮 / 常开触发
  try {
    ctx.on('agent/pre-step', async ({ agent, messages, signal }, next) => {
      try {
        if (signal?.aborted) return await next()
        const session = agent?.session
        if (!session || !session.id) return await next()
        // 仅根会话参与；子代理与派生会话直接放行，避免递归
        try {
          if (typeof ctx.subagents?.rootOf === 'function' && ctx.subagents.rootOf(agent) !== agent) return await next()
        } catch { /* 非子代理 */ }

        const config = effectiveConfig(agent.session)
        const lastUser = (Array.isArray(messages) ? messages : [])
          .map((m) => firstText(m?.content))
          .filter(Boolean)
          .pop() || ''
        const record = getState(session, config)

        if (!record) {
          if (!modeEnabled(session) || !lastUser) return await next()
          if (AUTO_SKIP_RE.test(lastUser)) return await next()
          const decision = await next()
          if (decision.kind === 'reject') return decision
          const controller = new AbortController()
          activeResearch.set(session.id, controller)
          if (signal) {
            if (signal.aborted) controller.abort(signal.reason)
            else signal.addEventListener?.('abort', () => controller.abort(signal.reason), { once: true })
          }
          setState(session, { state: 'researching', round: 1, command: lastUser, brief: '', seats: [] })
          try {
            const out = await runResearch(agent, { command: lastUser, round: 1, feedback: '', priorConclusion: '', seatsMeta: [], decided: [], config, signal: controller.signal })
            if (controller.signal.aborted) {
              setState(session, undefined)
              return decision
            }
            if (!out.ok) {
              setState(session, undefined)
              const reason = out.results.find((item) => !item.ok)?.error || '原因未知'
              return { ...decision, messages: [...decision.messages, notice(`【命令会诊模式·自动会诊失败】${out.failedSeats}/${out.totalSeats} 席未完成（${clip(reason, 160)}）。本条消息未进入等待拍板，按普通方式处理。`)] }
            }
            const seatsText = out.seats.map((s) => seatName(s)).join(' · ')
            const saved = archiveBrief(out.brief, {
              command: lastUser,
              round: 1,
              catalogLabel: out.catalog.label,
              status: '等待拍板（常开）',
              seats: seatsText,
              cwd: sessionCwd(session),
              archiveDir: config.archiveDir || undefined,
            })
            setState(session, { state: 'awaiting', round: 1, command: lastUser, brief: out.brief, seats: seatsText, seatsMeta: out.seatsMeta, decided: out.decided.map((item) => ({ ...item, fed: true })), conclusions: out.conclusions, pending: out.pending })
            const injected = notice([
              '【命令会诊模式·自动会诊】本条消息已由专家会诊，简报如下。',
              '请把简报整理后呈现给用户，并等待用户拍板（回复"开始"）；拍板前不要执行任何改动，也不要代替用户决策。',
              saved ? `（已存档：${saved}）` : '',
              '',
              out.brief,
            ].filter(Boolean).join('\n'))
            return { ...decision, messages: [...decision.messages, injected] }
          } catch (error) {
            setState(session, undefined)
            if (controller.signal.aborted) return decision
            const message = error instanceof Error ? error.message : String(error)
            return { ...decision, messages: [...decision.messages, notice(`【命令会诊模式·自动会诊失败】${clip(message, 200)}。本条消息未进入等待拍板，按普通方式处理。`)] }
          } finally {
            if (activeResearch.get(session.id) === controller) activeResearch.delete(session.id)
          }
        }

        if (record.state === 'researching') return await next()
        if (record.state !== 'awaiting') return await next()
        if (!lastUser) return await next()

        const decision = await next()
        if (decision.kind === 'reject') return decision

        if (CANCEL_RE.test(lastUser)) {
          setState(session, undefined)
          return { ...decision, messages: [...decision.messages, notice(`【命令会诊模式】用户取消了本次会诊，没有执行任何改动。原始命令：${clip(record.command || '', 200)}`)] }
        }

        if (APPROVE_RE.test(lastUser)) {
          setState(session, undefined)
          const message = [
            '【命令会诊模式·已拍板】用户已同意下面的会诊简报，现在按简报执行。',
            '',
            `原始命令：${record.command}`,
            '',
            record.brief,
          ].join('\n')
          return { ...decision, messages: [...decision.messages, notice(message)] }
        }

        if (isLowInfo(lastUser)) {
          return { ...decision, messages: [...decision.messages, notice('【命令会诊模式】这句没看出要补什么（不算一轮）。要补充就说明补哪块（例如"只要 3 年服务期"）；要执行回"开始"；要结束回"算了"。')] }
        }
        // 等待拍板时的寒暄/收到，不当作补充意见，避免白跑一轮
        if (AUTO_SKIP_RE.test(lastUser)) return decision

        const round = (Number(record.round) || 1) + 1
        if (round > config.maxRounds) {
          return { ...decision, messages: [...decision.messages, notice(`【命令会诊模式】已达轮数上限（${config.maxRounds} 轮），请直接回复"开始"执行或"算了"取消。`)] }
        }
        const priorSeats = record.seatsMeta || []
        const decided = nextDecided(record, lastUser)
        const priorConclusion = (record.conclusions || []).join('；') || clip(record.brief || '', 600)
        setState(session, { ...record, state: 'researching', round, seatsMeta: priorSeats, decided })
        const controller = new AbortController()
        activeResearch.set(session.id, controller)
        if (signal) {
          if (signal.aborted) controller.abort(signal.reason)
          else signal.addEventListener?.('abort', () => controller.abort(signal.reason), { once: true })
        }
        try {
          const out = await runResearch(agent, {
            command: record.command || lastUser,
            round,
            feedback: lastUser,
            priorConclusion,
            seatsMeta: priorSeats,
            decided,
            config,
            signal: controller.signal,
          })
          if (controller.signal.aborted) {
            setState(session, { ...record, state: 'awaiting' })
            return decision
          }
          if (!out.ok) {
            setState(session, { ...record, state: 'awaiting' })
            const reason = out.results.find((item) => !item.ok)?.error || '原因未知'
            return { ...decision, messages: [...decision.messages, notice(`【命令会诊模式】第 ${round} 轮会诊失败（${out.failedSeats}/${out.totalSeats} 席未完成：${clip(reason, 160)}），仍停在等待拍板。`)] }
          }
          const seatsText = out.seats.map((s) => seatName(s)).join(' · ')
          archiveBrief(out.brief, {
            command: record.command || lastUser,
            round,
            catalogLabel: out.catalog.label,
            status: '等待拍板',
            seats: seatsText,
            cwd: sessionCwd(session),
            archiveDir: config.archiveDir || undefined,
          })
          setState(session, { state: 'awaiting', round, command: record.command || lastUser, brief: out.brief, seats: seatsText, seatsMeta: out.seatsMeta, decided: out.decided.map((item) => ({ ...item, fed: true })), conclusions: out.conclusions, pending: out.pending })
          const message = [
            `【命令会诊模式·第 ${round} 轮会诊】用户补充：${clip(lastUser, 500)}`,
            '',
            out.brief,
            '',
            '仍等待用户拍板（回复"开始"），拍板前不要改动。',
          ].join('\n')
          return { ...decision, messages: [...decision.messages, notice(message)] }
        } catch (error) {
          setState(session, { ...record, state: 'awaiting' })
          if (controller.signal.aborted) return decision
          return { ...decision, messages: [...decision.messages, notice(`【命令会诊模式】续轮会诊失败（${error instanceof Error ? error.message : String(error)}），仍停在等待拍板。`)] }
        } finally {
          if (activeResearch.get(session.id) === controller) activeResearch.delete(session.id)
        }
      } catch (error) {
        log(ctx, 'pre-step handler failed: %o', error)
        return await next()
      }
    })
  } catch (error) {
    log(ctx, 'pre-step hook registration failed: %o', error)
  }

  ctx.effect(() => () => {
    memory.clear()
  }, 'dsh-prompt-confer: clear memory state')
}

// 供离线自检使用（不参与运行时）
export const __test = {
  loadConfig,
  loadCatalog,
  routeSeats,
  detectDomains,
  parseSeatOutput,
  cleanItem,
  assembleBrief,
  seatName,
  nextDecided,
  planSeats,
  isLowInfo,
}









