"""Re-exports from the tool SDK, `pointillviz_tool` (vendored in sdk/).

The dataset handle (`ds`), PluginError and the result checker belong to the
SDK, which the registry publishes and every tool's process imports. This
module re-exports them, so app code that imports from here
(`from backend.plugin_api import PluginError`) gets the very same objects:
`backend.plugin_api.PluginError is pointillviz_tool.PluginError`, so the server
catches under this name the refusals the SDK raises.
"""

from pointillviz_tool.dataset import KNN_CACHE_BUDGET_BYTES, Dataset, PluginError
from pointillviz_tool.results import (
    MAX_LOG_LINES, MAX_MATRIX_CELLS, MAX_SERIES_POINTS, MAX_SUMMARY_CHARS, MAX_TABLE_ROWS,
    MAX_VECTORS, OUTPUT_KINDS as RESULT_KEYS, check_result,
)
