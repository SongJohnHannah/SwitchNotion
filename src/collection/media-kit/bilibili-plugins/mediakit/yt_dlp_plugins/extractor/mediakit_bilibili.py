"""Prefer Bilibili's own HTTPS mirrors for DASH streams on MCDN edges."""
import re
from urllib.parse import urlsplit

from yt_dlp.extractor.bilibili import BiliBiliIE as _BiliBiliIE
from yt_dlp.utils.traversal import traverse_obj


def _mirror(primary, backups):
    try:
        source = urlsplit(primary)
    except ValueError:
        return None
    if not (source.hostname or '').endswith(('.mcdn.bilivideo.cn', '.edge.mountaintoys.cn')):
        return None
    filename = source.path.rsplit('/', 1)[-1]
    for url in backups:
        if not isinstance(url, str):
            continue
        try:
            target = urlsplit(url)
        except ValueError:
            continue
        # Keep the complete signed URL. Never splice hosts or switch tracks.
        if (target.scheme == 'https' and filename and target.path.rsplit('/', 1)[-1] == filename
                and re.fullmatch(r'[\w-]+\.bilivideo\.com(?::443)?', target.netloc, re.I | re.ASCII)):
            return url
    return None


class _MediaKitBiliBiliIE(_BiliBiliIE, plugin_name='mediakit'):
    def extract_formats(self, play_info):
        formats = super().extract_formats(play_info)
        mirrors = {}
        for stream in traverse_obj(play_info, ('dash', ('video', 'audio'), ..., {dict})):
            primary = stream.get('baseUrl') or stream.get('base_url') or stream.get('url')
            backups = stream.get('backupUrl') or stream.get('backup_url')
            if isinstance(primary, str) and isinstance(backups, list):
                mirror = _mirror(primary, backups)
                if mirror:
                    mirrors[primary] = mirror
        for fmt in formats:
            if fmt.get('url') in mirrors:
                fmt['url'] = mirrors[fmt['url']]
        return formats
