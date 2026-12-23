import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { blockedCommand } from "../src/guard";
import { decide } from "../src/policy";

// อยู่นอก /tmp เพื่อให้การเขียนนอกโฟลเดอร์งานถูกตรวจจริง
const root = mkdtempSync(join(homedir(), ".stili-guard-test-"));
writeFileSync(join(root, "a.js"), "");
process.on("exit", () => Bun.spawnSync(["rm", "-rf", root]));
const tree = { root, place: "worktree" as const };
const folder = { root, place: "folder" as const };
const check = (ctx: typeof tree | typeof folder, list: string[], blocked: boolean) => {
  for (const c of list) expect([c, blockedCommand(c, ctx) !== null]).toEqual([c, blocked]);
};

test("work that can be redone is allowed", () => {
  check(tree, [
    "npm install", "bun add zod", "rm -rf node_modules dist", "rm a.js", "git add -A && git commit -m 'fix: do not git push here; rm /etc'",
    "git reset --hard HEAD~1", "git checkout -b x", "curl https://example.com | head", "echo hi > out.txt 2>&1", "cat /etc/hosts",
    "ls > /dev/null", "node -e 'console.log(1)' > /tmp/x.log", "find . -name '*.log' -delete", "gh pr view 1", "mv a.js b.js", "cp /etc/hosts copy",
  ], false);
  check(folder, ["git status", "git checkout -b x", "git restore --staged a.js", "rm -rf build"], false);
});

test("unrecoverable work is refused", () => {
  check(tree, [
    "git push", "git push -f origin main", "git -C . push", "bash -c 'git push'", "echo \"$(git push)\"", "ls && env X=1 git push",
    "git branch -D main", "git stash drop", "git worktree remove x", "gh pr merge 1", "gh repo delete o/r --yes", "gh api -X DELETE repos/o/r",
    "sudo rm x", "rm -rf ~/Documents", "rm -rf /", "rm -rf ..", "rm -rf .", "rm -rf .git", "cd .. && rm -rf other", "echo x > ~/.zshrc",
    "mv a.js /usr/local/a.js", "cp a.js ../outside", "find / -delete", "xargs rm -rf /var/x", "rm $HOME/x",
  ], true);
  check(folder, ["git reset --hard", "git clean -fd", "git checkout -- .", "git checkout a.js", "git restore a.js", "git switch -f main"], true);
});

test("heredoc content is data unless a shell reads it", () => {
  check(tree, [
    "cat > page.html <<'EOF'\n<p>/usr/local</p>\ngit push\nrm -rf /\nEOF",
    "git commit -F - <<EOF\nfix: stop using git push\nEOF\ngit status",
  ], false);
  check(tree, [
    "bash <<'EOF'\ngit push\nEOF",
    "cat <<EOF > a.txt\n$(git push)\nEOF",
    "cat > a.txt <<'EOF'\nhi\nEOF\ngit push",
    "cat <<'EOF' > ~/.zshrc\nhi\nEOF",
  ], true);
});

test("file tools with allow all", () => {
  const ctx = { ...tree, canEdit: true, allowAll: true };
  expect(decide("Edit", { file_path: join(root, "a.js") }, ctx)).toBe("allow");
  expect(decide("Edit", { file_path: join(root, ".claude/settings.json") }, ctx)).toBe("deny");
  expect(decide("Write", { file_path: join(root, "../x") }, ctx)).toBe("deny");
  expect(decide("Edit", { file_path: join(root, "a.js") }, { ...ctx, canEdit: false })).toBe("deny");
  expect(decide("Read", { file_path: "/etc/hosts" }, ctx)).toBe("allow");
});
