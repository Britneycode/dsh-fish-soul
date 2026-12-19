"""Offline compatibility check for aiotieba 4.9.0; never uses credentials or connects."""
import asyncio
import importlib.metadata
import inspect
import socket
from unittest.mock import patch

import aiotieba


def deny_network(*args, **kwargs):
    raise AssertionError('network access is forbidden in this check')


async def check():
    assert importlib.metadata.version('aiotieba') == '4.9.0', 'check requires aiotieba 4.9.0'
    for name in ('init_websocket', 'get_group_msg', 'send_msg'):
        assert inspect.iscoroutinefunction(getattr(aiotieba.Client, name, None)), f'missing async API: {name}'
    assert callable(getattr(aiotieba.Client, 'get_chat_message_queue', None))
    async with aiotieba.Client() as client:
        assert not hasattr(client, '_ws_core'), 'historical callback example may need reevaluation'
        assert hasattr(client, '_ws_cores')
    print('aiotieba 4.9.0: import and unauthenticated lifecycle passed')
    print('private-message callback and actual platform operation: not verified')


with patch.object(socket.socket, 'connect', deny_network), patch.object(socket.socket, 'connect_ex', deny_network):
    asyncio.run(check())
