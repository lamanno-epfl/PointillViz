"""Re-export from the tool SDK: `pointillviz_tool.validate` runs the gates.

To check a tool from a terminal, use the SDK's
command line: `python -m pointillviz_tool validate <dir|bundle>` (with sdk/ on
PYTHONPATH). The host runs the same gates on every install (backend/plugins.py).
"""

from pointillviz_tool.validate import GATE_ORDER, RISK_KINDS, format_report, validate
