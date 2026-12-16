using System;
using System.Linq;

class FakeGlab {
  static int Main(string[] args) {
    if (args.Any(arg => arg.Contains("auto-merge")) && !(args.Length >= 2 && args[0] == "mr" && args[1] == "merge" && args.Contains("--auto-merge"))) {
      Console.Error.WriteLine("auto-merge was passed");
      return 2;
    }
    if (args.Length >= 2 && args[0] == "auth" && args[1] == "status") {
      Console.WriteLine("{\"hosts\":[{\"state\":\"success\"}]}");
      return 0;
    }
    if (args.Length >= 2 && args[0] == "ci" && args[1] == "list") {
      Console.WriteLine("[{\"id\":90,\"ref\":\"main\",\"status\":\"running\",\"sha\":\"abcdef1234567890\"}]");
      return 0;
    }
    if (args.Length >= 2 && args[0] == "repo" && args[1] == "view") {
      Console.WriteLine("{\"default_branch\":\"main\"}");
      return 0;
    }
    if (args.Length >= 2 && args[0] == "mr" && args[1] == "list") {
      Console.WriteLine("[{\"iid\":21,\"title\":\"Created from smoke\",\"source_branch\":\"feat\",\"target_branch\":\"main\"}]");
      return 0;
    }
    if (args.Length >= 2 && args[0] == "mr" && args[1] == "create") {
      if (!args.Contains("--yes") && !args.Contains("-y")) {
        Console.Error.WriteLine("needs --yes");
        return 2;
      }
      if (args.Contains("--fill") || args.Contains("--web") || args.Contains("push")) {
        Console.Error.WriteLine("unexpected flag");
        return 2;
      }
      var titleAt = Array.IndexOf(args, "--title");
      var title = titleAt >= 0 && titleAt + 1 < args.Length ? args[titleAt + 1] : "";
      if (title == "fail") {
        Console.Error.WriteLine("create denied");
        return 1;
      }
      Console.WriteLine("{\"iid\":21,\"title\":\"Created from smoke\"}");
      return 0;
    }
    if (args.Contains("view")) {
      Console.WriteLine("{\"iid\":7,\"title\":\"Smoke merge request with a long title that must wrap inside the center tab\",\"description\":\"First line of the description.\\nSecond line stays in the tab.\\nSupercalifragilisticexpialidocious-branch-name-without-spaces-should-wrap\",\"author\":{\"username\":\"ada\"},\"source_branch\":\"feature/very-long-source-branch-name-that-should-wrap\",\"target_branch\":\"main\",\"state\":\"opened\",\"draft\":true,\"web_url\":\"https://gitlab.example/group/project/-/merge_requests/7\",\"head_pipeline\":{\"id\":90,\"status\":\"running\",\"ref\":\"feature/very-long-source-branch-name-that-should-wrap\"}}");
      return 0;
    }
    if (args.Contains("note") && args.Contains("list")) {
      Console.WriteLine("[{\"id\":\"disc-1\",\"notes\":[{\"id\":7,\"system\":false,\"body\":\"Please look at this comment. It should wrap inside the tab and not force a horizontal scrollbar.\",\"author\":{\"username\":\"bea\"},\"position\":{\"new_path\":\"src/a.ts\",\"new_line\":12}},{\"id\":8,\"system\":true,\"body\":\"assigned\",\"author\":{\"username\":\"bot\"}}]}]");
      return 0;
    }
    if (args.Contains("merge")) {
      if (!args.Contains("--yes") && !args.Contains("-y")) {
        Console.Error.WriteLine("needs --yes");
        return 2;
      }
      Console.WriteLine("Auto-merge enabled");
      if (args.Contains("--auto-merge")) Console.WriteLine("flag-auto-merge");
      if (args.Contains("--squash")) Console.WriteLine("squash");
      if (args.Contains("--remove-source-branch")) Console.WriteLine("remove-source-branch");
      return 0;
    }
    if (args.Length >= 2 && args[0] == "mr" && args[1] == "checkout") {
      if (args.Any(arg => arg == "--worktree" || arg.StartsWith("--worktree="))) {
        Console.Error.WriteLine("worktree refused");
        return 2;
      }
      Console.WriteLine("Switched to branch feature/smoke");
      return 0;
    }
    if (args.Length >= 2 && args[0] == "mr" && args[1] == "diff") {
      if (args.Contains("8")) return 0;
      Console.WriteLine("diff --git a/src/a.ts b/src/a.ts");
      Console.WriteLine("--- a/src/a.ts");
      Console.WriteLine("+++ b/src/a.ts");
      Console.WriteLine("@@ -1 +1 @@");
      Console.WriteLine("-old");
      Console.WriteLine("+smoke-line");
      return 0;
    }
    if (args.Length >= 2 && args[0] == "ci" && args[1] == "get") {
      Console.WriteLine("{\"id\":90,\"status\":\"running\",\"ref\":\"feature/very-long-source-branch-name-that-should-wrap\",\"sha\":\"abcdef1234567890\",\"web_url\":\"https://gitlab.example/group/project/-/pipelines/90\",\"jobs\":[{\"id\":5,\"name\":\"unit\",\"stage\":\"test\",\"status\":\"failed\"}]}");
      return 0;
    }
    if (args.Length >= 2 && args[0] == "ci" && args[1] == "retry") {
      Console.WriteLine("retried");
      return 0;
    }
    if (args.Length >= 2 && args[0] == "ci" && args[1] == "trigger") {
      Console.WriteLine("triggered");
      return 0;
    }
    if (args.Length >= 3 && args[0] == "ci" && args[1] == "cancel") {
      Console.WriteLine(args[2] == "pipeline" ? "pipeline canceled" : "job canceled");
      return 0;
    }
    if (args.Length >= 1 && args[0] == "api") {
      var mergePath = args.Skip(1).FirstOrDefault(a => a.Contains("/merge_requests/") && a.EndsWith("/merge"));
      if (mergePath != null) {
        if (!args.Contains("auto_merge=true") || !args.Contains("merge_when_pipeline_succeeds=true")) {
          Console.Error.WriteLine("merge endpoint needs auto_merge and merge_when_pipeline_succeeds");
          return 2;
        }
        Console.WriteLine("Auto-merge enabled");
        Console.WriteLine("flag-auto-merge");
        if (args.Contains("squash=true")) Console.WriteLine("squash");
        if (args.Contains("should_remove_source_branch=true")) Console.WriteLine("remove-source-branch");
        return 0;
      }
      var endpoint = args.Length > 1 ? args[1] : "";
      if (endpoint.Contains("/trace")) {
        Console.WriteLine("\u001b[31mred\u001b[0m smoke-log-line");
        return 0;
      }
      Console.Error.WriteLine("unknown api " + endpoint);
      return 1;
    }
    if (args.Contains("approve")) {
      Console.WriteLine("approved");
      return 0;
    }
    if (args.Contains("note") && args.Contains("create")) {
      Console.WriteLine("noted");
      return 0;
    }
    Console.Error.WriteLine("unknown " + string.Join(" ", args));
    return 1;
  }
}
