"""Export only the public, static inputs to server-info when Seahub starts."""

import json
import logging
import os
from pathlib import Path
from tempfile import NamedTemporaryFile

from urllib.parse import urlsplit
from seahub.avatar import settings as avatar
from seahub.avatar.templatetags.group_avatar_tags import get_default_group_avatar_url
from seahub.avatar.util import get_default_avatar_url
from seahub.utils import FILEEXT_TYPE_MAP, get_service_url
from seahub.utils.file_types import IMAGE, VIDEO
from seahub import settings
from seahub.export_shell import MIDDLEWARE
from seahub.role_permissions.utils import get_enabled_role_permissions_by_role
from seahub.utils import HAS_FILE_SEARCH, HAS_FILE_SEASEARCH, is_pro_version


def login_settings(prefix):
    """Inputs for /api2/auth-token/ in Hono, or None to keep it in Seahub."""
    from django.core.cache import caches

    cache = caches["default"]
    location = urlsplit(settings.CACHES["default"]["LOCATION"])
    rates = settings.REST_FRAMEWORK["DEFAULT_THROTTLE_RATES"]
    if (
        type(cache).__module__ != "django.core.cache.backends.redis"
        or location.scheme != "redis"
        or location.path not in ("", "/")
        or rates.get("anon") != "60/minute"
        or settings.REST_FRAMEWORK.get("NUM_PROXIES") is not None
        or settings.REST_FRAMEWORK_THROTTING_WHITELIST
    ):
        return None
    perms = get_enabled_role_permissions_by_role()
    names = ("LOGIN_ATTEMPT_LIMIT", "FREEZE_USER_ON_LOGIN_FAILED", "ENABLE_TWO_FACTOR_AUTH")
    return {
        "cacheHost": f"{location.hostname}:{location.port or 6379}",
        "keyPrefix": cache.make_key(""),
        "attemptLimit": settings.CONSTANCE_CONFIG[names[0]][0],
        "attemptTimeout": settings.LOGIN_ATTEMPT_TIMEOUT,
        "freeze": bool(settings.CONSTANCE_CONFIG[names[1]][0]),
        "twoFactor": bool(settings.CONSTANCE_CONFIG[names[2]][0]),
        # With web settings disabled Seahub ignores leftover database rows.
        "keys": [prefix + name for name in names] if settings.CONSTANCE_ENABLED else [],
        "connect": {
            p: perms["can_connect_with_%s_clients" % c]
            for p, c in (("windows", "desktop"), ("linux", "desktop"), ("mac", "desktop"),
                         ("android", "android"), ("ios", "ios"))
        },
    }


def library_settings():
    """Whether Hono can create and delete libraries with all of Seahub's side effects."""
    from seahub import handlers, signals, utils
    from seahub.role_permissions.settings import ENABLED_ROLE_PERMISSIONS

    def receivers(signal):
        # seahub_settings.repo_created_callback and custom apps add their own.
        return {f"{r.__module__}.{r.__name__}" for group in signal._live_receivers(None) for r in group}

    database = settings.DATABASES["default"]
    events = utils.SeafEventsSession.kw["bind"].url
    activity = hasattr(handlers, "seafevents_api") and (
        (events.host, events.port, events.database)
        == (database["HOST"], int(database["PORT"]), database["NAME"])
    )
    return {
        "create": activity
        and receivers(signals.repo_created) == {"seahub.handlers.repo_created_cb"}
        and not (settings.ENABLE_METADATA_MANAGEMENT and settings.ENABLE_METADATA_FOR_NEW_LIBRARY),
        "delete": activity
        and receivers(signals.repo_deleted)
        == {
            "seahub.handlers.repo_deleted_cb",
            "seahub.share.models.remove_share_info",
            "seahub.repo_auto_delete.models.remove_repo_auto_del",
            "seahub.wiki.models.remove_wiki",
            "seahub.wiki2.models.remove_wiki",
        },
        "createRoles": {role: bool(p["can_add_repo"]) for role, p in ENABLED_ROLE_PERMISSIONS.items()},
    }


def export_settings():
    dest = Path("/run/seafile-public/settings.json")
    flags = ("DISABLE_SYNC_WITH_ANY_FOLDER", "CLIENT_SSO_VIA_LOCAL_BROWSER")
    prefix = getattr(settings, "CONSTANCE_DATABASE_PREFIX", "")
    url = urlsplit(get_service_url())
    text = [ext.strip() for ext in settings.CONSTANCE_CONFIG["TEXT_PREVIEW_EXT"][0].split(",")]
    image = (IMAGE, VIDEO) if settings.ENABLE_VIDEO_THUMBNAIL else (IMAGE,)
    values = {
        "nativeReads": (
            not is_pro_version()
            and not settings.MULTI_TENANCY
            and not getattr(settings, "MULTI_INSTITUTION", False)
            and not settings.ENABLE_SEAFILE_AI
            and not settings.ENABLE_LDAP
            and settings.TIME_ZONE in ("UTC", "Etc/UTC")
            and not settings.ENABLE_LIMIT_IPADDRESS
            and tuple(settings.MIDDLEWARE) == MIDDLEWARE
            and settings.LANGUAGE_CODE.startswith("en")
            and tuple(settings.AUTHENTICATION_BACKENDS)
            == ("seahub.base.accounts.AuthBackend",)
            and settings.REST_FRAMEWORK["DEFAULT_THROTTLE_RATES"]["user"]
            == "3000/minute"
            and settings.CONSTANCE_BACKEND
            == "constance.backends.database.DatabaseBackend"
        ),
        "viewOrg": not settings.CLOUD_MODE
        and get_enabled_role_permissions_by_role()["can_view_org"],
        "textExtensions": text,
        "textKey": prefix + "TEXT_PREVIEW_EXT",
        "previewMax": settings.FILE_PREVIEW_MAX_SIZE,
        "fileServerRoot": settings.FILE_SERVER_ROOT,
        "defaultAvatar": f"{url.scheme}://{url.netloc}" + get_default_avatar_url(),
        # None keeps custom avatars in Seahub when the stored file names differ from Hono's.
        "avatars": {
            "root": os.path.realpath(os.path.join(settings.MEDIA_ROOT, avatar.AVATAR_STORAGE_DIR)),
            "url": f"{url.scheme}://{url.netloc}{settings.MEDIA_URL}{avatar.AVATAR_STORAGE_DIR}",
            "size": avatar.AVATAR_DEFAULT_SIZE,
        }
        if not avatar.AVATAR_FILE_STORAGE
        and settings.STORAGES["default"] == {"BACKEND": "django.core.files.storage.FileSystemStorage"}
        and settings.MEDIA_URL.endswith("/")
        and avatar.AVATAR_HASH_USERDIRNAMES
        and avatar.AVATAR_HASH_FILENAMES
        and avatar.AVATAR_THUMB_FORMAT.lower() == "png"
        else None,
        "groupAvatar": get_default_group_avatar_url(),
        "thumbnails": os.path.realpath(os.path.join(settings.THUMBNAIL_ROOT, str(settings.THUMBNAIL_DEFAULT_SIZE))),
        "imageExtensions": [ext for ext, kind in FILEEXT_TYPE_MAP.items() if kind in image and ext not in text],
        "encryptedLibraries": settings.CONSTANCE_CONFIG["ENABLE_ENCRYPTED_LIBRARY"][0],
        "encryptedKey": prefix + "ENABLE_ENCRYPTED_LIBRARY",
        "version": settings.SEAFILE_VERSION,
        "libraryVersion": settings.ENCRYPTED_LIBRARY_VERSION,
        "hashAlgorithm": settings.ENCRYPTED_LIBRARY_PWD_HASH_ALGO,
        "hashParams": getattr(settings, "ENCRYPTED_LIBRARY_PWD_HASH_PARAMS", None),
        "pro": is_pro_version(),
        "search": HAS_FILE_SEARCH or HAS_FILE_SEASEARCH,
        "onlyOffice": getattr(settings, "ENABLE_ONLYOFFICE", False),
        "disableSync": settings.CONSTANCE_CONFIG[flags[0]][0],
        "browserSSO": settings.CONSTANCE_CONFIG[flags[1]][0],
        "checkOverrides": settings.CONSTANCE_ENABLED,
        "keys": [prefix + name for name in flags],
        "databaseBackend": settings.CONSTANCE_BACKEND
        == "constance.backends.database.DatabaseBackend",
    }
    try:
        values["login"] = login_settings(prefix)
    except Exception:
        logging.getLogger(__name__).exception("Password login stays in Seahub")
    try:
        values["libraries"] = library_settings()
    except Exception:
        logging.getLogger(__name__).exception("Library creation and deletion stay in Seahub")
    if hasattr(settings, "DESKTOP_CUSTOM_LOGO"):
        values["logo"] = settings.MEDIA_URL + settings.DESKTOP_CUSTOM_LOGO
    if hasattr(settings, "DESKTOP_CUSTOM_BRAND"):
        values["brand"] = settings.DESKTOP_CUSTOM_BRAND
    dest.parent.mkdir(parents=True, exist_ok=True)
    with NamedTemporaryFile(mode="w", dir=dest.parent, delete=False) as f:
        json.dump(values, f)
        os.fchmod(f.fileno(), 0o644)
    os.replace(f.name, dest)
