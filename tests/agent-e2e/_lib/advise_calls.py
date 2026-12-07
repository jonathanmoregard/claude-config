"""Reviewer dispatches that run through the launcher, for the ARTL graders.

SKILL.md runs each review as a background Bash call to
skills/advice-refine-test-loop/scripts/claude-advise. Such a call's prompt is
the capsule file its `--prompt-file` names, as the parent wrote it with the
Write tool earlier in the transcript; the command text stands in when no
Write of that file is recorded. Feed every main-thread tool_use block to
Calls.see() in order; it returns the call's prompt when the block is a
launcher run, else None.
"""
import shlex


class Calls:
    def __init__(self):
        self.writes = {}

    def see(self, block):
        inp = block.get("input") if isinstance(block.get("input"), dict) else {}
        if block.get("name") == "Write":
            self.writes[str(inp.get("file_path"))] = str(inp.get("content", ""))
            return None
        command = str(inp.get("command", ""))
        if block.get("name") != "Bash" or "claude-advise" not in command:
            return None
        try:
            words = shlex.split(command)
        except ValueError:
            return command
        for flag, value in zip(words, words[1:]):
            if flag == "--prompt-file" and value in self.writes:
                return self.writes[value]
        return command
