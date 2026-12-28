pub mod checkpoints;
pub mod exec;
pub mod graph;
mod handlers_basic;
mod handlers_hist;
mod handlers_repo;
mod handlers_sync;
mod handlers_worktree;
mod message;
mod parse;
pub mod ops;
pub mod push;
pub mod rebase;
pub mod repo;

use crate::rpc::frames::{ClientFrame, ServerFrame};

pub async fn invoke(frame: &ClientFrame) -> ServerFrame {
    let id = frame.id;
    let args = &frame.args;
    match frame.channel.as_str() {
        "git:status" => handlers_basic::git_status(id, args).await,
        "git:file-diff" => handlers_basic::git_file_diff(id, args).await,
        "git:stage" => handlers_basic::git_stage(id, args).await,
        "git:unstage" => handlers_basic::git_unstage(id, args).await,
        "git:discard" => handlers_basic::git_discard(id, args).await,
        "git:ignore" => handlers_basic::git_ignore(id, args).await,
        "git:blame" => handlers_basic::git_blame(id, args).await,
        "git:commit" => handlers_basic::git_commit(id, args).await,
        "git:head-message" => handlers_basic::git_head_message(id, args).await,
        "git:push" => handlers_sync::git_push(id, args).await,
        "git:push-branch" => handlers_sync::git_push_branch(id, args).await,
        "git:pull-branch" => handlers_sync::git_pull_branch(id, args).await,
        "git:branch-sync" => handlers_sync::git_branch_sync(id, args).await,
        "git:fetch" => handlers_sync::git_fetch(id, args).await,
        "git:log" => handlers_sync::git_log(id, args).await,
        "git:first-commit-subject" => handlers_sync::git_first_commit_subject(id, args).await,
        "git:push-preview" => handlers_sync::git_push_preview(id, args).await,
        "git:repos" => handlers_repo::git_repos(id, args).await,
        "git:commit-files" => handlers_repo::git_commit_files(id, args).await,
        "git:commit-file-diff" => handlers_repo::git_commit_file_diff(id, args).await,
        "git:branches" => handlers_repo::git_branches(id, args).await,
        "git:checkout" => handlers_repo::git_checkout(id, args).await,
        "git:branch-rename" => handlers_repo::git_branch_rename(id, args).await,
        "git:branch-delete" => handlers_repo::git_branch_delete(id, args).await,
        "git:cherry-pick" => handlers_repo::git_cherry_pick(id, args).await,
        "git:revert" => handlers_repo::git_revert(id, args).await,
        "git:reset" => handlers_repo::git_reset(id, args).await,
        "git:tag-create" => handlers_repo::git_tag_create(id, args).await,
        "git:tag-rename" => handlers_repo::git_tag_rename(id, args).await,
        "git:tag-delete" => handlers_repo::git_tag_delete(id, args).await,
        "git:drop-commit" => handlers_hist::git_drop_commit(id, args).await,
        "git:edit-message" => handlers_hist::git_edit_message(id, args).await,
        "git:squash-into" => handlers_hist::git_squash_into(id, args).await,
        "git:conflict-state" => handlers_hist::git_conflict_state(id, args).await,
        "git:conflict-resolve" => handlers_hist::git_conflict_resolve(id, args).await,
        "git:conflict-continue" => handlers_hist::git_conflict_continue(id, args).await,
        "git:conflict-abort" => handlers_hist::git_conflict_abort(id, args).await,
        "git:rebase" => handlers_hist::git_rebase(id, args).await,
        "git:checkout-rebase" => handlers_hist::git_checkout_rebase(id, args).await,
        "git:generate-message" => handlers_hist::git_generate_message(id, args).await,
        "worktree:create" => handlers_worktree::worktree_create(id, args).await,
        "worktree:remove" => handlers_worktree::worktree_remove(id, args).await,
        _ => ServerFrame::Result {
            id,
            ok: false,
            value: None,
            error: Some("not_ported".to_string()),
        },
    }
}