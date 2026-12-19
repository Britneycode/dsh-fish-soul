"""Fixture only: no network, credentials, or real platform library."""
import json
import os
import sys

failure = None
for line in sys.stdin:
    try:
        request = json.loads(line)
        ident = request['id']
        kind = request['type']
        if kind == 'ping':
            data = 'fixture-only'
        elif kind == 'inject':
            print(json.dumps({'type': 'event', 'event': request['event']}), flush=True)
            data = None
        elif kind == 'fail-next-send':
            if request.get('mode') not in ('reject', 'unknown'):
                raise ValueError('invalid fixture mode')
            failure = request['mode']
            data = None
        elif kind == 'send':
            if failure == 'unknown':
                os._exit(2)
            if failure == 'reject':
                failure = None
                print(json.dumps({'type': 'result', 'id': ident, 'ok': False}), flush=True)
                continue
            data = {'simulated': True}
        else:
            raise ValueError('unsupported fixture operation')
        print(json.dumps({'type': 'result', 'id': ident, 'ok': True, 'data': data}), flush=True)
    except (ValueError, KeyError, TypeError):
        sys.exit(1)
