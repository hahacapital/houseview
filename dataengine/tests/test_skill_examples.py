"""Every rule example in the backtest skill's rule reference parses with the real signal parser."""

import re
from pathlib import Path

import pytest
import yaml

from houseview_dataengine.expr import is_boolean, parse

RULE_REFERENCE = (
    Path(__file__).resolve().parents[2] / "plugin" / "skills" / "backtest" / "rule-reference.md"
)
_YAML_BLOCK = re.compile(r"^```yaml\r?\n(.*?)^```$", re.MULTILINE | re.DOTALL)


def _examples() -> list[str]:
    return _YAML_BLOCK.findall(RULE_REFERENCE.read_text(encoding="utf8"))


def test_rule_reference_has_examples():
    assert len(_examples()) >= 3


@pytest.mark.parametrize("block", _examples())
def test_example_signal_parses(block: str):
    rule = yaml.safe_load(block)
    assert isinstance(rule, dict)
    node = parse(rule["signal"], rule.get("params") or {})
    assert is_boolean(node), rule["signal"]
