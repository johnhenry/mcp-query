// A "jjhub-like" upstream: ~150 tools whose names follow a real hosted-VCS MCP server's (list_changes, get_change_diff,
// land_stack, ...), with schemas and descriptions generated to the shapes such servers have (a repo argument, ids, paging,
// enums, a nested object here and there, an outputSchema on some). Names are borrowed; the schemas are synthetic.
import type { RawTool } from "./rawUpstream.js";

const NAMES = `abandon_change acquire_workspace_lease amend_change append_change_handoff apply_project_field_rules archive_repository ask_jjhub assess_land_risk
cancel_workflow_run claim_change_mapping clear_project_automation clear_workspace_write_route commit_files connect_github create_change create_github_repository
create_repository create_saved_view create_service_token create_stack decide_confirmation delete_bookmark delete_project_field_rule delete_saved_view dequeue_change
describe_change disband_stack disconnect_github duplicate_change enqueue_change enqueue_stack erase_change_content execute_content_operation get_change
get_change_blockers get_change_context get_change_diff get_change_evolution get_change_handoff get_change_issue_context get_content_operation_request
get_deployment_evidence get_land_job get_landability_report get_operation_diff get_pending_confirmation get_project_automation get_project_v2_evidence
get_repository get_repository_overview get_review_health get_revset_query_result get_security_evidence get_stack get_stack_issue_context
get_stack_landability_report get_stack_review_health get_workflow_evidence get_workspace_write_route head_operation land_change land_stack list_agent_tasks
list_bookmarks list_change_files list_change_mappings list_changes list_check_runs list_check_runs_for_stack list_conflicts list_content_op_receipts
list_content_operation_requests list_erasures list_evolution_edges list_experiments list_force_land_audit list_links list_operations
list_pending_confirmations list_project_field_rules list_repositories list_reviewer_routing_audit list_revset_query_requests list_saved_views
list_service_tokens list_stacks list_workspace_agents list_workspace_leases post_review_comment preview_content_operation preview_project_item_updates
propose_patch prune_operation_log query_revset raise_conflict recommend_reviewers record_content_op_receipt recover_divergence redo refresh_external_dependencies
release_workspace_lease remove_reviewers reorder_stack reparent_change report_workspace_agent request_atomic_cross_repo_land request_confirmation_signature
request_review request_reviewers rerun_workflow_run resolve_conflict restack_change restore_change return_to_draft revoke_service_token send_test_notification
set_bookmark set_change_external_dependencies set_experiment set_primary_workspace set_project_automation set_stack_members set_workspace_write_route
split_change squash_change suggest_conflict_resolution summarize_change summarize_stack sync_github sync_repository unarchive_repository undo
update_repository upsert_project_field_rule whoami
list_issues get_issue create_issue update_issue close_issue list_labels add_label remove_label list_milestones create_milestone list_releases create_release
list_webhooks create_webhook delete_webhook list_branches get_branch compare_refs search_code search_issues search_changes`
  .split(/\s+/)
  .filter(Boolean);

const words = (n: string) => n.split("_");
const verb = (n: string) => words(n)[0]!;
const noun = (n: string) => words(n).slice(1).join(" ") || "state";

const VERBS: Record<string, string> = {
  get: "Fetch", list: "List", create: "Create", set: "Set", update: "Update", delete: "Delete", remove: "Remove", add: "Add", land: "Land", enqueue: "Queue",
  dequeue: "Remove from the queue", request: "Request", search: "Search", sync: "Synchronise", abandon: "Abandon", squash: "Squash", split: "Split",
  preview: "Preview", summarize: "Summarise", assess: "Assess", recommend: "Recommend", clear: "Clear", archive: "Archive", unarchive: "Unarchive",
};
const READ = new Set(["get", "list", "search", "preview", "summarize", "assess", "recommend", "query", "compare", "head", "whoami", "ask"]);
const DESTRUCTIVE = new Set(["delete", "abandon", "erase", "prune", "disband", "revoke", "remove", "disconnect", "archive"]);

export function bigCatalogTools(count = NAMES.length): RawTool[] {
  return NAMES.slice(0, count).map((name, i) => {
    const v = verb(name);
    const n = noun(name);
    const properties: Record<string, unknown> = { repo: { type: "string", description: "Repository as owner/name." } };
    const required = ["repo"];
    if (/change|stack|conflict|land|restack|reparent|handoff|evolution/.test(name)) {
      properties.change_id = { type: "string", description: "The change id (a stable id, not a commit hash)." };
      required.push("change_id");
    }
    if (v === "list" || v === "search") {
      properties.limit = { type: "integer", minimum: 1, maximum: 100, description: "Page size." };
      properties.cursor = { type: "string", description: "Opaque cursor from a previous page." };
      properties.state = { enum: ["open", "closed", "merged", "all"], description: "Filter by state." };
    }
    if (v === "search") {
      properties.query = { type: "string", description: "Search text." };
      required.push("query");
    }
    if (v === "create" || v === "update" || v === "set" || v === "upsert") {
      properties.fields = {
        type: "object",
        description: `The ${n} fields.`,
        properties: { title: { type: "string" }, body: { type: "string" }, labels: { type: "array", items: { type: "string" } }, assignee: { type: ["string", "null"] }, settings: { type: "object", additionalProperties: { type: "string" } } },
      };
    }
    const tool: RawTool = {
      name,
      description: `${VERBS[v] ?? "Run"} ${n.replace(/_/g, " ")} for a repository${i % 5 === 0 ? ". Results are paged; pass the returned cursor back to get the next page" : ""}.`,
      inputSchema: { type: "object", properties, required },
      annotations: { readOnlyHint: READ.has(v), destructiveHint: DESTRUCTIVE.has(v) },
      handler: () => ({ content: [{ type: "text", text: JSON.stringify({ tool: name }) }] }),
    };
    if (i % 3 === 0) {
      tool.handler = () => ({ structuredContent: { items: [{ id: `${name}-1`, title: `${name} result`, state: "open" }], nextCursor: null } });
      tool.outputSchema = { type: "object", properties: { items: { type: "array", items: { type: "object", properties: { id: { type: "string" }, title: { type: "string" }, state: { enum: ["open", "closed", "merged"] } }, required: ["id"] } }, nextCursor: { type: ["string", "null"] } }, required: ["items"] };
    }
    return tool;
  });
}

export const BIG_CATALOG_SIZE = NAMES.length;
