"""Run NousResearch Hermes Agent (AIAgent) against the benchmark tool protocol.

stdin line 1: {"prompt", "instructions", "tools": [{"name", "description", "parameters"}], "baseUrl", "model"}
Tool calls: stdout {"name", "arguments"}; one stdin line {"text": "..."} is the result.
Final: stdout {"final": "..."}. Only protocol JSON is written to stdout.
"""
import json
import logging
import os
import sys
import tempfile
import threading

PROTOCOL_IN = sys.stdin
PROTOCOL_OUT = sys.stdout
# Keep agent prints, warnings and logs away from the protocol stream.
sys.stdout = sys.stderr
logging.disable(logging.CRITICAL)

TOOLSET = "benchmark_supplied"
TOOL_LOCK = threading.Lock()


def main() -> None:
    line = PROTOCOL_IN.readline()
    if not line:
        raise SystemExit("missing first JSON line on stdin")
    request = json.loads(line)
    prompt = request.get("prompt", "")
    instructions = request.get("instructions")
    tools = request.get("tools") or []
    base_url = request["baseUrl"]
    model = request["model"]

    with tempfile.TemporaryDirectory(prefix="hermes-bench-", dir=os.getcwd()) as root:
        root_path = os.path.abspath(root)
        hermes_home = os.path.join(root_path, "hermes")
        user_home = os.path.join(root_path, "home")
        os.makedirs(hermes_home, exist_ok=True)
        os.makedirs(user_home, exist_ok=True)
        os.environ.update({
            "HERMES_HOME": hermes_home,
            "HOME": user_home,
            "XDG_CONFIG_HOME": os.path.join(root_path, "config"),
            "XDG_CACHE_HOME": os.path.join(root_path, "cache"),
            "XDG_DATA_HOME": os.path.join(root_path, "data"),
            "XDG_STATE_HOME": os.path.join(root_path, "state"),
        })
        # Supplied tools must be visible directly, never replaced by Hermes's tool_search bridge.
        with open(os.path.join(hermes_home, "config.yaml"), "w", encoding="utf-8") as config:
            config.write("tools:\n  tool_search:\n    enabled: off\n")

        memory = request.get("memory", False)
        if memory:
            if tools:
                raise ValueError("memory-only benchmark")
            os.symlink(os.path.join(os.getcwd(), "memories"), os.path.join(hermes_home, "memories"))

        from run_agent import AIAgent
        from tools.registry import registry

        if tools:
            def make_handler(tool_name):
                def handler(args, **_kwargs):
                    with TOOL_LOCK:
                        PROTOCOL_OUT.write(json.dumps({"name": tool_name, "arguments": args}) + "\n")
                        PROTOCOL_OUT.flush()
                        reply_line = PROTOCOL_IN.readline()
                        if not reply_line:
                            raise RuntimeError("stdin closed before tool result")
                        return json.loads(reply_line)["text"]
                return handler

            for tool in tools:
                name = tool["name"]
                registry.register(
                    name=name,
                    toolset=TOOLSET,
                    schema={
                        "name": name,
                        "description": tool.get("description", ""),
                        "parameters": tool.get("parameters") or {"type": "object", "properties": {}},
                    },
                    handler=make_handler(name),
                    override=True,
                )

        agent = AIAgent(
            base_url=base_url,
            api_key="local",
            provider="custom",
            api_mode="chat_completions",
            model=model,
            enabled_toolsets=["memory"] if memory else [TOOLSET],
            max_iterations=20,
            reasoning_config={"enabled": True,"effort":"low"},
            quiet_mode=True,
            verbose_logging=False,
            save_trajectories=False,
            skip_context_files=True,
            load_soul_identity=False,
            # At the pinned revision this disables external providers. Explicitly
            # enabling the memory toolset still loads the built-in MemoryStore.
            skip_memory=True,
            skip_memory_prompt=not memory,
            skip_background_review=True,
            checkpoints_enabled=False,
        )
        try:
            history = None
            while prompt:
                result = agent.run_conversation(prompt, system_message=instructions, conversation_history=history)
                history = result.get("messages")
                final = result.get("final_response") or ""
                PROTOCOL_OUT.write(json.dumps({"final": final}) + "\n")
                PROTOCOL_OUT.flush()
                if not request.get("multi"):
                    break
                followup = PROTOCOL_IN.readline()
                prompt = json.loads(followup)["prompt"] if followup else None
        finally:
            agent.close()


if __name__ == "__main__":
    main()
