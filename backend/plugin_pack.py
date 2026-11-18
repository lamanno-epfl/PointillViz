"""A shortcut to the tool SDK's command line: `python -m pointillviz_tool pack`.

    python -m backend.plugin_pack <dir> [-o OUT]

works from a checkout of PointillViz (the backend package puts its
vendored SDK on the path), and runs exactly that command.
"""

import sys

from pointillviz_tool.__main__ import main

if __name__ == "__main__":
    sys.exit(main(["pack", *sys.argv[1:]]))
