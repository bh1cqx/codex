use super::*;
use crate::agent::control::StatusSubscription;
use crate::agent::status::is_final;
use crate::tools::handlers::multi_agents_spec::WaitAgentTimeoutOptions;
use crate::tools::handlers::multi_agents_spec::create_wait_agent_tool_v1;
use codex_protocol::error::CodexErr;
use codex_protocol::error::CodexErrorDetails;
use codex_tools::ToolSpec;
use futures::FutureExt;
use futures::StreamExt;
use futures::stream::FuturesUnordered;
use std::collections::HashMap;
use std::time::Duration;
use tokio::time::timeout;

#[derive(Default)]
pub(crate) struct Handler {
    options: WaitAgentTimeoutOptions,
}

impl Handler {
    pub(crate) fn new(options: WaitAgentTimeoutOptions) -> Self {
        Self { options }
    }
}

impl ToolExecutor<ToolInvocation> for Handler {
    fn tool_name(&self) -> ToolName {
        ToolName::namespaced(MULTI_AGENT_V1_NAMESPACE, "wait_agent")
    }

    fn spec(&self) -> ToolSpec {
        create_wait_agent_tool_v1(self.options)
    }

    fn search_info(&self) -> Option<ToolSearchInfo> {
        multi_agent_tool_search_info(
            "wait_agent wait agent subagent status final result complete timeout targets",
            self.spec(),
        )
    }

    fn handle(&self, invocation: ToolInvocation) -> codex_tools::ToolExecutorFuture<'_> {
        Box::pin(self.handle_call(invocation))
    }
}

impl Handler {
    async fn handle_call(
        &self,
        invocation: ToolInvocation,
    ) -> Result<Box<dyn crate::tools::context::ToolOutput>, FunctionCallError> {
        let ToolInvocation {
            session,
            step_context,
            payload,
            call_id,
            ..
        } = invocation;
        let turn = step_context.turn.clone();
        let arguments = function_arguments(payload)?;
        let args: WaitArgs = parse_arguments(&arguments)?;
        let receiver_thread_ids = parse_agent_id_targets(args.targets)?;
        let local_agent_control = session
            .services
            .local_agent_runtime
            .control(session.session_id());
        let mut threads = Vec::with_capacity(receiver_thread_ids.len());
        let mut receiver_agents = Vec::with_capacity(receiver_thread_ids.len());
        let mut target_by_thread_id = HashMap::with_capacity(receiver_thread_ids.len());
        for receiver_thread_id in &receiver_thread_ids {
            let thread = local_agent_control
                .owned_live_thread(*receiver_thread_id)
                .await;
            let authorized = thread.is_ok();
            threads.push(thread);
            if !authorized {
                continue;
            }
            let agent_metadata = local_agent_control
                .get_agent_metadata(*receiver_thread_id)
                .unwrap_or_default();
            target_by_thread_id.insert(
                *receiver_thread_id,
                agent_metadata
                    .agent_path
                    .as_ref()
                    .map(ToString::to_string)
                    .unwrap_or_else(|| receiver_thread_id.to_string()),
            );
            receiver_agents.push(CollabAgentRef {
                thread_id: *receiver_thread_id,
                agent_nickname: agent_metadata.agent_nickname,
                agent_role: agent_metadata.agent_role,
            });
        }

        let timeout_ms = args.timeout_ms.unwrap_or(DEFAULT_WAIT_TIMEOUT_MS);
        let timeout_ms = match timeout_ms {
            ms if ms <= 0 => {
                return Err(FunctionCallError::RespondToModel(
                    "timeout_ms must be greater than zero".to_owned(),
                ));
            }
            ms => ms.clamp(MIN_WAIT_TIMEOUT_MS, MAX_WAIT_TIMEOUT_MS),
        };

        session
            .emit_turn_item_started(
                &turn,
                &TurnItem::CollabAgentToolCall(CollabAgentToolCallItem {
                    id: call_id.to_string(),
                    tool: CollabAgentTool::Wait,
                    status: CollabAgentToolCallStatus::InProgress,
                    sender_thread_id: session.thread_id,
                    receiver_thread_ids: receiver_agents
                        .iter()
                        .map(|agent| agent.thread_id)
                        .collect(),
                    receiver_agents: receiver_agents.clone(),
                    prompt: None,
                    model: None,
                    reasoning_effort: None,
                    agents_states: Default::default(),
                }),
            )
            .await;

        let mut status_rxs = Vec::with_capacity(receiver_thread_ids.len());
        let mut initial_final_statuses = Vec::new();
        for (id, thread) in receiver_thread_ids.iter().zip(threads) {
            let subscription = async {
                let mut updates = local_agent_control.subscribe_thread_status(thread?).await;
                let initial = updates
                    .next()
                    .await
                    .transpose()?
                    .ok_or(CodexErr::InternalAgentDied)?;
                Ok::<_, CodexErr>((initial, updates))
            }
            .await;
            match subscription {
                Ok((initial, updates)) => {
                    let status = initial.status().cloned().unwrap_or(AgentStatus::NotFound);
                    if is_final(&status) {
                        initial_final_statuses.push((*id, status));
                    }
                    status_rxs.push((*id, updates));
                }
                Err(err) if matches!(err.details(), CodexErrorDetails::ThreadNotFound(_)) => {
                    initial_final_statuses.push((*id, AgentStatus::NotFound));
                }
                Err(err) => {
                    session
                        .emit_turn_item_completed(
                            &turn,
                            TurnItem::CollabAgentToolCall(CollabAgentToolCallItem {
                                id: call_id.to_string(),
                                tool: CollabAgentTool::Wait,
                                status: CollabAgentToolCallStatus::Failed,
                                sender_thread_id: session.thread_id,
                                receiver_thread_ids: Vec::new(),
                                receiver_agents: Vec::new(),
                                prompt: None,
                                model: None,
                                reasoning_effort: None,
                                agents_states: Default::default(),
                            }),
                        )
                        .await;
                    return Err(collab_agent_error(*id, err));
                }
            }
        }

        let mut restarting = false;
        let statuses = if !initial_final_statuses.is_empty() {
            initial_final_statuses
        } else {
            let mut futures = FuturesUnordered::new();
            for (id, rx) in status_rxs.into_iter() {
                futures.push(wait_for_final_status(id, rx));
            }
            let mut results = Vec::new();
            let next = tokio::select! {
                biased;
                next = timeout(Duration::from_millis(timeout_ms as u64), futures.next()) => next.ok().flatten(),
                () = session.services.local_agent_runtime.daemon_drain.cancelled() => {
                    restarting = true;
                    None
                }
            };
            if let Some(result) = next {
                results.push(result?);
                while let Some(Some(result)) = futures.next().now_or_never() {
                    results.push(result?);
                }
            }
            results
        };

        let timed_out = statuses.is_empty() && !restarting;
        let mut statuses_by_id = statuses.clone().into_iter().collect::<HashMap<_, _>>();
        let status = if restarting {
            CollabAgentToolCallStatus::Interrupted
        } else {
            wait_tool_call_status(&statuses_by_id)
        };
        statuses_by_id.retain(|id, status| {
            target_by_thread_id.contains_key(id) && !matches!(status, AgentStatus::NotFound)
        });
        let result = WaitAgentResult {
            status: statuses
                .into_iter()
                .map(|(id, status)| {
                    let target = target_by_thread_id.get(&id).cloned();
                    (target.unwrap_or_else(|| id.to_string()), status)
                })
                .collect(),
            timed_out,
            message: restarting.then(|| "Wait interrupted for a daemon restart.".to_string()),
        };
        let receiver_agents = if restarting {
            receiver_agents
        } else {
            wait_receiver_agents(&statuses_by_id, &receiver_agents)
        };

        session
            .emit_turn_item_completed(
                &turn,
                TurnItem::CollabAgentToolCall(CollabAgentToolCallItem {
                    id: call_id.into(),
                    tool: CollabAgentTool::Wait,
                    status,
                    sender_thread_id: session.thread_id,
                    receiver_thread_ids: receiver_agents
                        .iter()
                        .map(|agent| agent.thread_id)
                        .collect(),
                    receiver_agents,
                    prompt: None,
                    model: None,
                    reasoning_effort: None,
                    agents_states: statuses_by_id,
                }),
            )
            .await;

        Ok(wait_agent_output(result))
    }
}

fn wait_tool_call_status(statuses: &HashMap<ThreadId, AgentStatus>) -> CollabAgentToolCallStatus {
    if statuses
        .values()
        .any(|status| matches!(status, AgentStatus::Errored(_) | AgentStatus::NotFound))
    {
        CollabAgentToolCallStatus::Failed
    } else {
        CollabAgentToolCallStatus::Completed
    }
}

fn wait_receiver_agents(
    statuses: &HashMap<ThreadId, AgentStatus>,
    receiver_agents: &[CollabAgentRef],
) -> Vec<CollabAgentRef> {
    if statuses.is_empty() {
        return Vec::new();
    }

    let mut agents = Vec::with_capacity(statuses.len());
    let mut seen = HashMap::with_capacity(receiver_agents.len());
    for receiver_agent in receiver_agents {
        seen.insert(receiver_agent.thread_id, ());
        if statuses.contains_key(&receiver_agent.thread_id) {
            agents.push(receiver_agent.clone());
        }
    }

    let mut extras = statuses
        .keys()
        .filter(|thread_id| !seen.contains_key(thread_id))
        .map(|thread_id| CollabAgentRef {
            thread_id: *thread_id,
            agent_nickname: None,
            agent_role: None,
        })
        .collect::<Vec<_>>();
    extras.sort_by_key(|agent| agent.thread_id.to_string());
    agents.extend(extras);
    agents
}

impl CoreToolRuntime for Handler {
    fn matches_kind(&self, payload: &ToolPayload) -> bool {
        matches!(payload, ToolPayload::Function { .. })
    }
}

#[derive(Debug, Deserialize)]
struct WaitArgs {
    #[serde(default)]
    targets: Vec<String>,
    timeout_ms: Option<i64>,
}

#[derive(Debug, Deserialize, Serialize, PartialEq, Eq)]
pub(crate) struct WaitAgentResult {
    pub(crate) status: HashMap<String, AgentStatus>,
    pub(crate) timed_out: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) message: Option<String>,
}

async fn wait_for_final_status(
    thread_id: ThreadId,
    mut updates: StatusSubscription,
) -> Result<(ThreadId, AgentStatus), FunctionCallError> {
    while let Some(snapshot) = updates.next().await {
        let snapshot = snapshot.map_err(|err| collab_agent_error(thread_id, err))?;
        let status = snapshot.status().cloned().unwrap_or(AgentStatus::NotFound);
        if is_final(&status) {
            return Ok((thread_id, status));
        }
    }
    // The authorized runtime is gone; a new runtime with this ID has a different subscription.
    Ok((thread_id, AgentStatus::NotFound))
}
