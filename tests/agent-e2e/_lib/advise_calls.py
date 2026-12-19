"""Reviewer runs outside `Agent`, for the ARTL graders.

SKILL.md runs each review through the artl broker's MCP tool,
mcp__artl_broker__review; such a call's prompt is its own `capsule` input,
and its delivery is the call's tool_result. Older arms ran
skills/advice-refine-test-loop/scripts/claude-advise as a background Bash
call instead: that call's prompt is the capsule file its `--prompt-file`
names, as the parent wrote it with the Write tool earlier in the transcript;
the command text stands in when no Write of that file is recorded. Feed
every main-thread tool_use block to Calls.see() in order; it returns the
call's prompt when the block is a review run, else None.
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
        if block.get("name") == "mcp__artl_broker__review":
            return str(inp.get("capsule", ""))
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
