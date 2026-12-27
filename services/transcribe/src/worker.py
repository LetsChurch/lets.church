"""Worker entry point. Loads all models once, then runs the Temporal worker loop."""

from __future__ import annotations

import asyncio
import logging
import os
import signal
import sys

import torch
from dotenv import load_dotenv
from temporalio.client import Client
from temporalio.worker import Worker

from . import activities
from .durations import parse_duration
from .models import initialize_models
from .storage import set_temporal_client

load_dotenv()

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s %(name)s %(levelname)s %(message)s",
    handlers=[logging.StreamHandler(sys.stdout)],
)
logger = logging.getLogger(__name__)


async def main() -> None:
    temporal_address = os.getenv("TEMPORAL_ADDRESS", "localhost:7233")
    # Unset ("default") in production; dev worktrees each get their own.
    temporal_namespace = os.getenv("TEMPORAL_NAMESPACE", "default")
    identity = os.getenv("IDENTITY", "transcribe")
    task_queue = os.getenv("TRANSCRIBE_TASK_QUEUE", "transcribe")
    max_concurrent = int(os.getenv("MAX_CONCURRENT_ACTIVITY_TASK_EXECUTIONS", "1"))
    # How long a running transcription gets to finish once the pod is told to
    # stop; after that it is cancelled and handed back to Temporal to retry.
    # Keep it below the pod's terminationGracePeriodSeconds.
    shutdown_grace = parse_duration(os.getenv("TEMPORAL_SHUTDOWN_GRACE_TIME", "0s"))

    whisper_model = os.getenv("WHISPER_MODEL", "base")
    wtpsplit_model = os.getenv("WTPSPLIT_MODEL", "sat-12l-sm")
    titanet_model = os.getenv("TITANET_MODEL", "nvidia/speakerverification_en_titanet_large")
    align_enabled = os.getenv("ALIGN_ENABLED", "true").lower() not in ("0", "false", "no")

    device = "cuda" if torch.cuda.is_available() else "cpu"
    compute_type = "float16" if device == "cuda" else "int8"

    logger.info(
        f"starting transcribe worker: identity={identity} queue={task_queue} "
        f"temporal={temporal_address} namespace={temporal_namespace} device={device}"
    )
    logger.info(
        f"models: whisper={whisper_model} wtpsplit={wtpsplit_model} "
        f"titanet={titanet_model} align={align_enabled} "
        f"cohere_transcribe_2={','.join(sorted(activities.COHERE_TRANSCRIBE_2_LANGUAGES)) or 'off'}"
    )

    initialize_models(
        whisper_model=whisper_model,
        device=device,
        compute_type=compute_type,
        wtpsplit_model=wtpsplit_model,
        titanet_model=titanet_model,
        align_enabled=align_enabled,
    )

    # Readiness marker — kubelet readinessProbe checks for this file. We only
    # touch it after initialize_models completes successfully, which exercises
    # the GPU (model.to(device) + torchmetrics dummy kernel launch). If the
    # PyTorch/CUDA build doesn't support the host GPU's compute capability the
    # call above raises and the pod stays unready instead of silently idling.
    try:
        with open("/tmp/ready", "w") as f:
            f.write("ok\n")
    except OSError:
        logger.exception("failed to write readiness marker")

    logger.info("models initialized; connecting to Temporal")

    client = await Client.connect(temporal_address, namespace=temporal_namespace, identity=identity)
    set_temporal_client(client)

    worker = Worker(
        client,
        task_queue=task_queue,
        activities=[
            activities.transcribe,
            activities.retranscribe_words,
            activities.retranscribe_clips,
        ],
        max_concurrent_activities=max_concurrent,
        graceful_shutdown_timeout=shutdown_grace,
    )

    # Worker.run() installs no signal handlers, and Python's default SIGTERM
    # kills the process on the spot: a deploy would drop the running
    # transcription without telling Temporal, which then only retries it
    # after the heartbeat timeout. Shut down instead, so it can finish or be
    # handed back.
    loop = asyncio.get_running_loop()
    shutdown_tasks: set[asyncio.Task[None]] = set()

    def request_shutdown(signame: str) -> None:
        logger.info(f"{signame} received; shutting down (grace {shutdown_grace})")
        task = loop.create_task(worker.shutdown())
        shutdown_tasks.add(task)
        task.add_done_callback(shutdown_tasks.discard)

    for sig in (signal.SIGTERM, signal.SIGINT):
        loop.add_signal_handler(sig, request_shutdown, sig.name)

    logger.info(f"polling task queue {task_queue!r}")
    await worker.run()
    logger.info("worker stopped")


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        logger.info("stopped by user")
    except Exception:
        logger.exception("worker crashed")
        sys.exit(1)
