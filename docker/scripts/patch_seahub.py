"""Apply fork-specific changes to the bundled Seahub 13.0.32."""
from pathlib import Path
import sys


def patch_history(source):
    # Both history APIs resolve the same three fields for each revision.
    # Keep the cache on the request, never across users or requests.
    for name, arg in [('get_new_file_history_info', 'ent'), ('get_file_history_info', 'commit')]:
        signature = f'def {name}({arg}):'
        call = f'{name}({arg})'
        if source.count(signature) != 1 or source.count(call) != 2:
            raise ValueError(f'Unexpected Seahub history helper: {name}')
        source = source.replace(signature, f'def {name}({arg}, creators=None):')
        source = source.replace(call, f'{name}({arg}, creators)')
    old = """    url, is_default, date_uploaded = api_avatar_url(creator_name)

    info['creator_avatar_url'] = url
    info['creator_email'] = creator_name
    info['creator_name'] = email2nickname(creator_name)
    info['creator_contact_email'] = email2contact_email(creator_name)"""
    new = """    if creators is None:
        creators = {}
    if creator_name not in creators:
        creators[creator_name] = (api_avatar_url(creator_name)[0],
                                  email2nickname(creator_name),
                                  email2contact_email(creator_name))
    info['creator_email'] = creator_name
    info['creator_avatar_url'], info['creator_name'], info['creator_contact_email'] = creators[creator_name]"""
    if source.count(old) != 2 or source.count('        # argument check\n') != 2:
        raise ValueError('Unexpected Seahub history view')
    return source.replace(old, new).replace('        # argument check\n', '        creators = {}\n')


if __name__ == '__main__':
    root = Path(sys.argv[1])
    history = root / 'api2/endpoints/file_history.py'
    patched = patch_history(history.read_text())
    compile(patched, str(history), 'exec')
    history.write_text(patched)
