from functools import partial

import pytest

import grab.core.leader as leader_module
from grab.transactions.store import AttemptStore


@pytest.fixture(autouse=True)
def synthetic_local_leader_root(tmp_path, monkeypatch, request):
    if request.node.get_closest_marker("live"):
        return  # The live canary shares the product lock and checks the real journal.
    monkeypatch.setattr(
        leader_module,
        "LocalLeader",
        partial(leader_module.LocalLeader, tmp_path / "synthetic-leader"),
    )
    # Offline strategies that omit a store path also need an isolated journal.
    original_init = AttemptStore.__init__

    def isolated_store_init(self, root=None):
        original_init(
            self, tmp_path / "synthetic-transactions" if root is None else root
        )

    monkeypatch.setattr(AttemptStore, "__init__", isolated_store_init)
