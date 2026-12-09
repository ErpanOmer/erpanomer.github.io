import { execFileSync } from "child_process";

export function remarkModifiedTime() {
    return function (tree, file) {
        const filepath = file.history[0];
        if (!filepath) return;
        try {
            const result = execFileSync("git", ["log", "-1", "--pretty=format:%cI", filepath], {
                encoding: "utf8",
                stdio: ["ignore", "pipe", "ignore"],
            }).trim();
            if (result) {
                file.data.astro.frontmatter.lastModified = result;
            }
        } catch {
            // Keep existing frontmatter lastModified on environments without git history.
        }
    };
}
