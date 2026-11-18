"""PointillViz backend — ingest, convert, serve, region summary."""

import os
import sys

# The community-tool SDK (`pointillviz_tool`) is vendored in sdk/, a byte copy
# of the registry's (scripts/sync_sdk.sh). On the path here, so every
# `backend.*` import can reach it, and first, so it is this copy and not some
# other installed version that both the server and its tools run.
_SDK = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "sdk")
if _SDK not in sys.path:
    sys.path.insert(0, _SDK)
