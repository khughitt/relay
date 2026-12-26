// Shared contracts for checked JavaScript; this module has no runtime exports.
/**
 * @typedef {(typeof import('./harnesses.js').IDENTITY_HARNESSES)[number]} Harness
 * @typedef {(typeof import('./harnesses.js').HARNESSES)[number]} ActiveHarness
 * @typedef {{state:'absent'}|{state:'empty'}|{state:'present',value:string}|{state:'invalid',reason:'not-unicode'}|{state:'invalid',reason:'control-characters',value:string}|{state:'unverified',value:string}} NativeEntry
 * @typedef {'idle'|'working'|'needs-input'|'needs-approval'|'done'|'error'} State
 * @typedef {'session-start'|'prompt'|'before-tool'|'activity'|'idle'|'needs-input'|'needs-approval'|'turn-end'|'turn-error'|'session-end'} Kind
 * @typedef {{platform: 'linux'|'darwin', host: string, bootId: string|null, pid: number, start: string}} Handle
 * @typedef {{agents: number, other: number}} Background
 * @typedef {{id: string, harness: Harness, sessionId: string, scope: 'process'|'session'|'worker', root?: string, process: Handle|null, cwd: string, repoRoot: string|null, remote: string|null, projectKey: string, project: string, state: State, updatedAt: number, background?: Background}} Agent
 * @typedef {{schema: 2, generation: string, revision: number, agents: Record<string, Agent>}} Snapshot
 * @typedef {{native: Record<string,NativeEntry>, nativeSource:'raw'|'decoded', nativeSession:boolean}} NativeEvidence
 * @typedef {{harness:Harness, role:'session'|'daemon'|'bg-pty-host', process:Handle}} HarnessBoundary
 * @typedef {NativeEvidence & {schema:1} & ({status:'outside'}|({harness:Harness,boundary:HarnessBoundary,hint:string|null} & ({status:'resolved',agent:Agent,rootSession:string|null}|{status:'unresolved',code:string,message:string})))} WhoamiResult
 * @typedef {{name: string, input: Record<string, unknown>, command: string|null}} Tool
 * @typedef {{schema: 1, kind: Kind, harness: Harness, nativeEvent: string, agentId: string, sessionId: string, root?: string, cwd: string, stopHookActive?: boolean, background?: Background|null, tool: Tool|null}} Event
 * @typedef {{code: string, message: string, agentId?: string}} Diagnostic
 * @typedef {{snapshot: Snapshot|null, changed: boolean, reaped: string[], diagnostics: Diagnostic[]}} RegistryResult
 * @typedef {{status: 'alive'|'dead'|'unknown', reason: string}} Liveness
 * @typedef {{pid: number, ppid: number, comm: string, tty: string|boolean|null, starttime: string, state: string|null}} ProcessRow
 * @typedef {{clock?: () => number, deadline?: number}} Deadline
 * @typedef {ReturnType<typeof import('./bus/proc.js').createProcessOps>} ProcessOps
 * @typedef {ReturnType<typeof import('./bus/paths.js').paths>} Paths
 * @typedef {{io?: typeof import('node:fs/promises')}} IOOptions
 * @typedef {Deadline & IOOptions & {paths?: Paths, processOps?: ProcessOps, now?: () => number, uuid?: () => string, gitContext?: typeof import('./bus/identity.js').gitContext, resolveSessionPid?: (adapter: Adapter) => number|null, agyAppDataDir?: string|null, env?: NodeJS.ProcessEnv, importSqlite?: () => Promise<typeof import('node:sqlite')>, admitCommit?: () => boolean}} RegistryOptions
 * @typedef {{refuse: boolean, context: boolean}} Capability
 * @typedef {{decision: 'allow'|'deny', reason?: string, context?: string}} Reply
 * @typedef {{stdout: string, stderr: string, exitCode: number}} Output
 * @typedef {{startPid?: number, ancestors?: (pid: number) => ProcessRow[], executableOf?: (pid: number) => string, argvOf?: (pid: number) => string[]}} AncestryOptions
 * @typedef {{events: Readonly<Record<string, {kind: Kind, level: State|null}>>, hookEvents: Readonly<Record<string, HookEventEntry>>, replies: Readonly<Record<string, Capability>>, outerTimeouts: Readonly<{default: number, max: Readonly<Record<string, number>>} & Record<string, number|Readonly<Record<string, number>>>>, stateForEvent: (event: string) => State|null, reduceState: (level: State|null, previous?: State|null, context?: {background?: Background}) => State|null, encodeReply: (event: string, reply: Reply) => Output, resolveSessionPid: (options?: AncestryOptions) => number|null, resolveTerminalPid: (options?: AncestryOptions) => number|null, isHarness: (row: ProcessRow, ops: {executableOf: (pid: number) => string}) => boolean, backgroundOf?: (data: Record<string, any>, nativeEvent: string) => Background|null|undefined, workerIdOf?: (data: Record<string, any>, nativeEvent: string) => string|null, failureExitCode?: 0|1, nativeFields?: (data: Record<string, any>, nativeEvent: string) => Record<string, any>}} Adapter
 * @typedef {'session-start'|'prompt'|'before-tool'|'after-tool'|'tool-error'|'activity'|'idle'|'needs-input'|'needs-approval'|'turn-end'|'turn-error'|'session-end'|'child-start'|'child-stop'|'model-change'|'compact-start'|'compact-end'} HookKind
 * @typedef {{kind: HookKind, registry: boolean}} HookEventEntry
 * @typedef {{nativeEvent: string, fields: string[]}} PrivateSelection
 * @typedef {{name: string, role: 'guard'|'notice'|'observer', kinds: (HookKind|'reconcile')[], harnesses: ActiveHarness[]|null, tools: string[]|null, nativeEvents: string[]|null, argv: string[], timeoutMs: number, purpose?: 'addressed-delivery', registry?: 'occurrence'|'snapshot', privateFields?: PrivateSelection[]}} Subscriber -- on role 'guard', omitted privateFields means all applicable fields while [] means none
 * @typedef {{schema: 3, searchPath: string[], subscribers: Subscriber[]}} Subscribers
 * @typedef {{agentId: string, sessionId: string, root?: string}} HookIdentity
 * @typedef {{schema: 2, kind: HookKind, harness: Harness, nativeEvent: string, cwd: string, identity: Fact<HookIdentity>, facts: Record<string, Fact<any>>, tool: null|{name: Fact<string>, id: Fact<string>}, private: Record<string, Fact<any>>}} HookEvent
 * @typedef {{status: 'ready', generation: string, revision: number}|{status: 'unavailable', code: string}|{status: 'not-requested'}} RegistryAccess
 * @typedef {{schema: 2, type: 'event', subscriber: string, event: HookEvent, registry: RegistryAccess}} SubscriberEnvelope
 * @typedef {SubscriberEnvelope & {sessionHandle: Handle|null, deliveryDeadline: number}} AddressedStopEnvelope
 * @typedef {{schema: 2, type: 'reconcile', subscriber: string, registry: RegistryAccess, reaped: string[]}} ReconcileEnvelope
 * @typedef {{outerMs: number, totalMs: number, inputMs: number, registryMs: number, reserveMs: number, marginMs: number, subscribersMs: number}} Budget
 * @typedef {{status: string, exitCode: number|null, signal: string|null, stdout: string, stderr: string, error?: unknown, cleanup?: 'complete'|'failed', timings?: {runMs: number, cleanupMs: number}}} ChildResult
 * @typedef {{kind: 'user', agentId?: never}|{kind: 'agent', agentId: string}} Party
 * @typedef {{project: string|null, taskId: string|null, cwd: string|null}} Context
 * @typedef {{id: string, label: string, description: string|null}} Option
 * @typedef {{id: string, header: string, prompt: string, type: 'boolean'|'single'|'multi'|'text', options: Option[], recommended: string|null, allowOther: boolean, maxLength: number|null}} Item
 * @typedef {{class: 'clarification'|'artifact-review'|'authorization', expiresAt: number, native: {harness: 'claude-code'|'codex'|'opencode', sessionId: string, callId: string}|null, artifact: {ref: string, revision: string}|null, supersedes: string|null, items: Item[]}} Question
 * @typedef {{type: 'boolean', value: boolean}|{type: 'choice', optionIds: string[]}|{type: 'other'|'text', text: string}} Value
 * @typedef {{answerId: string, surface: string, outcome: 'answered'|'declined', artifactRevision: string|null, values: Record<string, Value>}} Answer
 */
/**
 * A native value with its validity explicit: missing when absent, invalid without copying the rejected value.
 * @template T
 * @typedef {{status: 'valid', value: T}|{status: 'missing'}|{status: 'invalid'}} Fact
 */
/**
 * @template {string} K
 * @template B
 * @typedef {{schema: 1, id: string, kind: K, correlationId: string, from: Party, to: Party, createdAt: number, context: Context, body: B}} Envelope
 */
/**
 * @typedef {Envelope<'question', Question>} QuestionMessage
 * @typedef {Envelope<'answer', Answer>} AnswerMessage
 * @typedef {Envelope<'defer', {surface: string}>} DeferMessage
 * @typedef {Envelope<'withdrawal', {reason: string}>} WithdrawalMessage
 * @typedef {Envelope<'notice', {expiresAt: number, title: string, text: string, level: 'info'|'warn'}>} NoticeMessage
 * @typedef {QuestionMessage|AnswerMessage|DeferMessage|WithdrawalMessage|NoticeMessage} Message
 * @typedef {'pending'|'answered'|'handed'|'consumed'|'unconfirmed'|'undeliverable'|'released'|'withdrawn'|'expired'} QuestionState
 * @typedef {{seq: number|null, at: number, state: string, cause: string}} LogRow
 * @typedef {{schema: 1, id: string, seq: number|null, updatedAt: number, log: LogRow[]}} EntryFrame
 * @typedef {{bin:string,home:string,socket:string,evidence:string}} CodexConfig
 * @typedef {{threadId:string,turnId:string,itemId:string}} CodexTuple
 * @typedef {{answers:Record<string,{answers:string[]}>}} CodexAnswers
 * @typedef {Record<string,string>|CodexAnswers} NativeAnswers
 * @typedef {{kind:'codex',tuple:CodexTuple,generationBinding:Handle,items:{relayId:string,nativeId:string}[],rolloutPath?:string}} CodexOwner
 * @typedef {{sender: PeerMember, recipient: PeerMember, attemptedAt: number|null, receivedAt: number|null, consumedBy: Party|null}} AddressedDelivery
 * @typedef {{handback:false,waiter:null,connector?:never,terminal?:never,addressed:AddressedDelivery}} AddressedRoute
 * @typedef {{handback:boolean,waiter:Handle|null,connector?:never,terminal?:never,addressed?:never}|{handback:true,connector:CodexOwner,terminal:boolean,waiter?:never,addressed?:never}|AddressedRoute} QuestionRoute
 * @typedef {EntryFrame & {kind: 'question', question: QuestionMessage, state: QuestionState, presentation: 'inbox'|'desktop', route: QuestionRoute, answer: AnswerMessage|null, handedAt: number|null, observed: NativeAnswers|null, withdrawal: {reason: string}|null, supersededBy: string|null, messages: {at: number, message: Message}[], observations: {at: number, surface: string, answers: NativeAnswers}[]}} QuestionEntry
 * @typedef {EntryFrame & {kind: 'notice', notice: NoticeMessage, state: 'active'|'expired', seen: boolean}} NoticeEntry
 * @typedef {{boundary: 'mid-turn'|'turn-end', route: string, at: number}} NoticeSlot
 * @typedef {{sender: PeerMember, recipient: PeerMember, push: NoticeSlot|null, fallback: NoticeSlot|null, receivedAt: number|null, senderLost: {status: 'gone'|'replaced', at: number}|null}} NoticeRoute
 * @typedef {EntryFrame & {kind: 'addressed-notice', notice: NoticeMessage, state: 'pending'|'received'|'withdrawn'|'expired', route: NoticeRoute, withdrawal: {reason: 'sender'|'user'}|null}} AddressedNoticeEntry
 * @typedef {'open'|'join'|'message'|'close'} PeerKind
 * @typedef {'lead'|'reviewer'} PeerRole
 * @typedef {NoticeEntry & {seq: number}} PeerEntry
 * @typedef {{agentId: string, process: Handle}} PeerMember
 * @typedef {PeerMember|{kind:'local-user'}} AddressedActor
 * @typedef {QuestionEntry & {route:AddressedRoute}} AddressedEntry
 * @typedef {{entry: AddressedEntry, routeEvidence: {disposition: string, manualCoordination: boolean}, bindings: {sender: string, recipient: string}}} AddressedStatus
 * @typedef {{id:string, sender:string}} AddressedPrompt
 * @typedef {{id: string, taskId: string, lead: PeerMember, reviewer: PeerMember|null, state: 'open'|'closed'|'expired', expiresAt: number, closed: {by: string, reason: string, seq: number}|null, notices: {seq: number, id: string, kind: 'join'|'message', from: string, to: string, text: string, at: number, seen: boolean}[]}} PeerRun
 * @typedef {Omit<QuestionEntry,'route'> & {route:{handback:boolean,waiter:Handle|null}}} PublicQuestionEntry
 * @typedef {PublicQuestionEntry|NoticeEntry} PublicEntry
 * @typedef {PublicEntry & {seq:number}} PublicStoredEntry
 * @typedef {{mode: 'here'|'away', updatedAt: number}} Presence
 * @typedef {{harness:string, version:string, mode:string, configuration:string, covered:boolean, gaps:string[]}} HoldCoverage
 * @typedef {{revision:number, configuration:string, refs:string[], fenced:boolean|null, load:'drained'|'busy'|null, stopped:boolean, ended:boolean, discharged:boolean, continued:'prior-work'|'after-prompt'|null, withheld:string|null, missing:string|null, root:PeerMember|null}} HoldObservation
 * @typedef {{agentId:string, process:Handle|null, source:'issuance'|'entrant', root:PeerMember|null, live:'alive'|'gone'|'unknown', receivedAt:number|null, waits:{id:string,process:Handle}[], waited:boolean, woke:boolean, observation:HoldObservation|null, unavailable:boolean}} HoldRow
 * @typedef {{member:PeerMember, reason:string, releaser:boolean}} HoldExemption
 * @typedef {{id:string, openedAt:number, deadline:number, expiresAt:number, exemption:HoldExemption|null, host:string, snapshot:string|null, rows:HoldRow[]}} HoldStart
 * @typedef {{revision:number, at:number, actor:AddressedActor|'service', reason:'explicit'|'expiry', operationId:string|null}} HoldClose
 * @typedef {EntryFrame & Omit<HoldStart,'expiresAt'> & {kind:'hold', purpose:'quiet-host', state:'active'|'closed', issuer:{kind:'local-user'}, expiresAt:number, initialExpiry:number, revision:number, close:HoldClose|null, extensions:{id:string, expiresAt:number, revision:number}[], coverage:HoldCoverage[]|null, gaps:string[], overflow:boolean, inventoryUnavailable:boolean, exemptLive:HoldRow['live']|null, deadlineMissed:boolean, acquiredAt:number|null}} HoldEntry
 * @typedef {'shared-subsystem'|'save-for-shutdown'} StrongHoldPurpose
 * @typedef {'information'|StrongHoldPurpose} BroadcastPurpose
 * @typedef {{id:string,purpose:BroadcastPurpose,issuer:{kind:'local-user'}|({kind:'agent'} & PeerMember)}} BroadcastPrompt
 * @typedef {{revision:number, configuration:string, observedAt:number, refs:string[], park:'all'|'empty'|null, resources:boolean, handoff:boolean, fence:'entry'|'sustained'|'lost'|null, discharged:boolean, missing:string|null}} BroadcastObservation
 */
/**
 * @template T
 * @typedef {{operationId:string, digest:string, at:number, revision:number, result:T}} BroadcastMilestone
 */
/**
 * @typedef {'unknown'|'incomplete'|'entry-fenced'|'parked'|'quiescent'|'released'} BroadcastOutcome
 */
/**
 * @template T
 * @typedef {BroadcastMilestone<T> & {requestedBy:AddressedActor,outcome:BroadcastOutcome}} VerifiedMilestone
 */
/**
 * @typedef {{agentId:string, process:Handle|null, source:'issuance'|'entrant', route:string|null, attemptedAt:number|null,
 *   received:BroadcastMilestone<{received:true}>|null,
 *   decision:BroadcastMilestone<{accepted:boolean,reason:string|null}>|null,
 *   parked:VerifiedMilestone<BroadcastObservation>|null, quiescent:VerifiedMilestone<BroadcastObservation>|null,
 *   released:VerifiedMilestone<BroadcastObservation>|null, observation:VerifiedMilestone<BroadcastObservation>|null,
 *   invalidation:VerifiedMilestone<{reason:string, observation:BroadcastObservation|null}>|null}} BroadcastRow
 * @typedef {{revision:number, at:number, actor:AddressedActor|'service', reason:'received'|'empty'|'expiry'|'withdrawn'|'explicit', operationId:string|null}} BroadcastClose
 * @typedef {EntryFrame & {kind:'hold', state:'active'|'closed', issuer:AddressedActor, host:string, openedAt:number, deadline:number, revision:number,
 *   membershipRevision:number, close:BroadcastClose|null, snapshot:string|null, rows:BroadcastRow[], gaps:string[], overflow:boolean, inventoryUnavailable:boolean}} BroadcastFrame
 * @typedef {BroadcastFrame & {purpose:'information',text:string}} InformationEntry
 * @typedef {BroadcastFrame & {purpose:StrongHoldPurpose,scope:string,configuration:string,exemption:HoldExemption|null,acquisitionEnded:boolean,acquiredAt:number|null}} StrongHoldEntry
 * @typedef {InformationEntry|StrongHoldEntry} BroadcastEntry
 * @typedef {HoldEntry|BroadcastEntry} AnyHold
 * @typedef {{id:string, launcher:Handle, label:string}} LaunchInput
 * @typedef {EntryFrame & LaunchInput & {kind:'launch', purpose:'quiet-host', state:'open'|'ended', live:'alive'|'gone'|'unknown', enteredAt:number, endedAt:number|null, end:'left'|'launcher gone'|null}} LaunchEntry
 * @typedef {QuestionEntry|NoticeEntry|AddressedNoticeEntry|AnyHold|LaunchEntry} Entry
 * @typedef {Entry & {seq: number}} StoredEntry
 * @typedef {{code: string, message?: string, answer?: AnswerMessage|null, revision?: string}} Refusal
 */
/**
 * @template {Entry} [E=Entry]
 * @typedef {{entry: E, changed: boolean, error: Refusal|null}} Result
 */
/**
 * @typedef {{entry: Entry|null, error: Refusal|null, passthrough?: never}|{passthrough: true, entry?: never, error?: never}} InboxResult
 * @typedef {{type: 'entry', entry: Entry}|{type: 'presence', presence: {mode: string, updatedAt: number}}} InboxEvent
 * @typedef {Awaited<ReturnType<typeof import('./serve/inbox.js').openInbox>>['inbox']} Inbox
 * @typedef {Awaited<ReturnType<typeof import('./serve/client.js').connectSocket>>} Connection
 * @typedef {{name: string, value: string, values?: string[], required?: boolean, variadic?: boolean}} Argument
 * @typedef {{names: string[], value: string, values?: string[], required?: boolean, repeatable?: boolean}} Flag
 * @typedef {{path: string[], summary: string, options?: Flag[], args?: Argument[], output?: string, protocol?: string}} Command
 * @typedef {{path: string, before: string|null, after: string}} Change
 * @typedef {{schema: 1, harness: string, changes: Change[], evidence: {harness: string, version: string}|null}} Artifact
 * @typedef {{schema: 1, harness: string, version: string, probes: {event: string, reply: string, outerMs: number, passed: boolean}[], routes?: {name: string, passed: boolean, note: string}[]}} Evidence
 * @typedef {{event: string, matcher?: string, outerMs: number, handback?: boolean}} Binding
 * @typedef {{text: string, harness: string, relayBin: string, subscribersPath: string, nodeBin?: string, retireFamiliar?: boolean|string, bindings?: Binding[]}} HookPlan
 * @typedef {Omit<HookPlan, 'harness'> & {target: string, subscribers: Subscribers, evidence?: Evidence|null, withAsk?: boolean, installedVersion?: string,
 *   events?: string[], qualification?: HookQualification|null, observations?: ContractBlock[], identity?: QualificationTarget, warn?: (message: string) => void}} InstallPlan
 * @typedef {'passed'|'unknown'|'unavailable'|'unsupported'|'not-applicable'} BuildStatus
 * @typedef {{status: BuildStatus, evidence: string[], owner?: string}} BuildCheck
 * @typedef {{failure: BuildCheck, cleanup: BuildCheck, latency: BuildCheck, policyEquivalence: BuildCheck}} BuildChecks
 * @typedef {'guard'|'notice'|'observer'|'registry'} QualificationRole
 * @typedef {{event: string, role: QualificationRole, outerMs: number, cases: string[]} & BuildChecks} BuildRoute
 * @typedef {{relayCommit: string, configDigest: string|null, platform: string, note?: string, routes: BuildRoute[]}} BuildEntry
 * @typedef {'passed'|'drift'|'unknown'|'not-applicable'} ContractStatus
 * @typedef {{status: ContractStatus, at: string, evidence: string[], owner?: string}} ContractCheck
 * @typedef {{selection: ContractCheck, decode: ContractCheck, nativeReply: ContractCheck, liveDelivery: ContractCheck, retryFlag: ContractCheck, outerFailure: ContractCheck}} ContractChecks
 * @typedef {{event: string, role: QualificationRole, cases: string[], contextLimit: number|null} & ContractChecks} ContractRoute
 * @typedef {{version: string, sessionMode: string, platform: string, relayCommit: string, note?: string, routes: ContractRoute[]}} ContractBlock
 * @typedef {{schema: 2, harness: 'claude-code'|'codex'|'agy', build: BuildEntry[], contract: ContractBlock[], note?: string}} HookQualification
 * @typedef {{version: string, sessionMode: string, platform: string, relayCommit: string, event: string, role: QualificationRole, check: string, cell: ContractCheck,
 *   cases: string[], contextLimit: number|null, source: 'record'|'store'}} ContractObservation
 * @typedef {{harness: string, build: BuildEntry[], cells: ContractObservation[]}} MergedQualification
 * @typedef {{status: 'passed'|'not-applicable', provenance: 'observed'|'carried', from: {version: string, at: string}}} ResolvedCheck
 * @typedef {{check: string, code: 'missing'|'unknown'|'drift'|'not-passed'|'not-observed'|'budget'|'cases'|'context-limit', reason: string, owner?: string}} QualificationGap
 * @typedef {{event: string, role: string, outerMs: number, cases: string[], contextLimit: number|null, checks: Record<string, ResolvedCheck>}} AdmittedRoute
 * @typedef {{attempt: string, at: string, block: ContractBlock}} StoredObservation
 * @typedef {{target: string, artifact: string, recoveryCommand: string, at: string}} Cutover
 * @typedef {{version: string, mode: string, at: string, authority: string, by: string, attempts: string[]}} AttemptReset
 * @typedef {{schema: 1, harness: string, observations: StoredObservation[], attempts: Record<string, Record<string, Record<string, unknown>[]>>, resets: AttemptReset[], alarms: Record<string, unknown>[], cutovers: Cutover[]}} ContractStore
 * @typedef {{schema: 1, harness: string, observations: StoredObservation[]}} SharedObservations
 * @typedef {{schema: 1, writers: {harness: string, platform: string, host: string}[]}} WriterDeclaration
 * @typedef {{harness: string, version: string, mode: string, platform: string, relayCommit: string|null, configDigest: string}} QualificationTarget
 * @typedef {{events: string[], node: string|null, relay: string, subscribers: string|null}} RelayPair
 * @typedef {RelayPair & {nodeDigest: string|null, binaryDigest: string, configDigest: string|null}} PairDigests
 * @typedef {Error & {code?: string|number, killed?: boolean, signal?: string, stderr?: string, status?: number, entry?: QuestionEntry, supported?: readonly number[]}} Failure
 */
export {};

/**
 * The private socket is JSON on the wire; callers get an operation's response shape.
 * @typedef {PublicQuestionEntry & {answer: AnswerMessage}} AnsweredEntry
 * @typedef {{'agent.submit': AddressedStatus, 'agent.get': AddressedStatus, 'agent.status': AddressedStatus, 'agent.receive': AddressedStatus, 'agent.answer': AddressedStatus, 'agent.withdraw': AddressedStatus, 'agent.take': AddressedStatus, 'agent.list': {seq:number, entries:AddressedEntry[]}, 'agent.watch': {seq:number}, 'agent.attempt': {requests:AddressedPrompt[],broadcasts?:unknown,notices?:unknown}, 'agent.pending': {pending?:unknown}}} AddressedResponses
 * @typedef {ReturnType<typeof import('./serve/quiet-host/index.js').createQuietHost>} QuietHost
 * @typedef {import('./serve/quiet-host/wait.js').WaitReply} QuietWaitReply
 * @typedef {{'quiet-host.open':Awaited<ReturnType<QuietHost['open']>>, 'quiet-host.extend':Awaited<ReturnType<QuietHost['extend']>>, 'quiet-host.close':Awaited<ReturnType<QuietHost['close']>>,
 * 'quiet-host.lookup':Awaited<ReturnType<QuietHost['lookup']>>, 'quiet-host.status':Awaited<ReturnType<QuietHost['status']>>, 'quiet-host.watch':{seq:number},
 * 'quiet-host.received':Awaited<ReturnType<QuietHost['memberEvent']>>, 'quiet-host.check':Awaited<ReturnType<QuietHost['memberEvent']>>,
 * 'quiet-host.wait':QuietWaitReply, 'quiet-host.detach':Awaited<ReturnType<QuietHost['detach']>>,
 * 'quiet-host.enter':Awaited<ReturnType<QuietHost['enter']>>, 'quiet-host.leave':Awaited<ReturnType<QuietHost['leave']>>}} QuietHostResponses
 * @typedef {Record<'broadcast.open'|'broadcast.lookup'|'broadcast.read'|'broadcast.received'|'broadcast.decide'|'broadcast.status'|'broadcast.check'|'broadcast.close'|'broadcast.enter',Record<string,unknown>>} BroadcastResponses
 * @typedef {AddressedResponses & QuietHostResponses & BroadcastResponses & {hello: {protocol: number, schema: number, relay: string}, ask: {entry: PublicQuestionEntry, passthrough?: false}|{passthrough: true, entry?: never}, handed: {entry: AnsweredEntry}, take: {entry: AnsweredEntry}, confirm: {entry: PublicQuestionEntry}, answer: {entry: PublicQuestionEntry}, defer: {entry: PublicQuestionEntry}, withdraw: {entry: PublicQuestionEntry}, notify: {entry: NoticeEntry}, seen: {entry: NoticeEntry}, list: {seq: number, entries: PublicStoredEntry[]}, get: {entry: PublicStoredEntry}, 'presence.get': {presence: Presence}, 'presence.set': {presence: Presence}, watch: {seq: number}}} SocketResponses
 * @typedef {{ok: false, error: Refusal & {message: string}, entry?: PublicEntry|null, supported?: readonly number[], passthrough?: never}} SocketFailure
 * @typedef {{type: 'state', entry: PublicQuestionEntry}|{type:'entry',entry:PublicEntry}|{type:'presence',presence:Presence}|{type:'agent.entry',entry:AddressedEntry}|{type:'quiet-host.status',status:QuietHostResponses['quiet-host.status']}|({type:'quiet-host.closed'} & QuietWaitReply)} SocketPush
 */
/**
 * @template T
 * @typedef {({ok: true} & T)|SocketFailure} SocketReply
 */

/**
 * The public inbox client (docs/api.md, "Inbox client"). An `entry` key on a failed reply marks a refusal.
 * @typedef {{ok: false, error: {code: string, message: string}, entry: PublicEntry|null, answer?: Message, revision?: string}} InboxRefusal
 * @typedef {{ok: false, error: {code: string, message: string}}} InboxFailure
 */
/**
 * @template T
 * @typedef {({ok: true} & T)|InboxRefusal|InboxFailure} InboxReply
 */
/**
 * @typedef {{protocol: number, schema: number, relay: string,
 *   list(selection?: {since?: number, states?: string[]}): Promise<InboxReply<{seq: number, entries: PublicEntry[]}>>,
 *   get(id: string): Promise<InboxReply<{entry: PublicEntry}>>,
 *   watch(since: number, onEvent: (event: {type: 'entry', entry: PublicEntry}|{type: 'presence', presence: Presence}) => void): Promise<InboxReply<{seq: number}>>,
 *   answer(message: Message): Promise<InboxReply<{entry: PublicQuestionEntry}>>,
 *   defer(message: Message): Promise<InboxReply<{entry: PublicQuestionEntry}>>,
 *   presence(): Promise<InboxReply<{presence: Presence}>>,
 *   setPresence(mode: 'here'|'away'): Promise<InboxReply<{presence: Presence}>>,
 *   closed: Promise<void>, close(): void}} InboxConnection
 */
