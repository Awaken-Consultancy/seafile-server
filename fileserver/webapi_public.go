package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/url"
	"os"
	"path"
	"strings"
	"time"

	"github.com/haiwen/seafile-server/fileserver/utils"
)

// The visitor side of plain public links. The TypeScript process has already
// read the link row (no password, no scope, not expired); this repeats
// Seahub's library checks as the user who created the link.
type publicRequest struct {
	User     string
	Repo     string
	Link     string // the shared path, without a trailing slash
	Path     string // what the visitor asks for, relative to Link
	Kind     string // page, list, file or thumbnail
	Size     int    // requested thumbnail size
	Token    string // view, download-link or upload-link
	Siblings bool
	IP       string
	Agent    string
}

func servePublic(w http.ResponseWriter, r *http.Request) {
	var q publicRequest
	var out any = true
	err := errUnsupported
	if r.Method == "POST" && json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20)).Decode(&q) == nil {
		if r.URL.Path == "/public-audit" {
			auditPublic(q.Repo, q.Path, q.IP, q.Agent)
			err = nil
		} else {
			out, err = webPublic(r.Context(), q)
		}
	}
	replyWebWrite(w, out, err)
}

// auditPublic mirrors send_file_access_msg for a visitor, who has no user name.
func auditPublic(repo, file, ip, agent string) {
	event, _ := json.Marshal(map[string]string{"msg_type": "file-download-share-link", "user_name": "",
		"ip": ip, "user_agent": agent, "repo_id": repo, "file_path": file})
	_, _ = rpcclient.Call("publish_event", "seahub.audit", string(event))
}

// publicPath resolves a visitor's path below the link, refusing any form that
// could leave the shared folder or name one entry in two ways.
func publicPath(link, sub string) (string, bool) {
	for _, p := range []string{link, sub} {
		if !strings.HasPrefix(p, "/") || path.Clean(p) != p || strings.ContainsRune(p, 0) {
			return "", false
		}
	}
	return path.Join(link, sub), true
}

func webPublic(ctx context.Context, q publicRequest) (any, error) {
	call := rpcclient.Call
	real, ok := publicPath(q.Link, q.Path)
	if !ok || !utils.IsValidUUID(q.Repo) || q.User == "" {
		return nil, errUnsupported
	}
	if _, err := webRead(ctx, "/ping", webRequest{User: q.User}); err != nil {
		return nil, err
	}
	raw, err := call("seafile_get_repo", q.Repo)
	repo, _ := raw.(map[string]any)
	if err != nil || repo["id"] != q.Repo || repo["encrypted"] != false || repo["is-virtual"] != false ||
		repo["is-corrupted"] != false || repo["version"] != float64(1) {
		return nil, errUnsupported
	}
	// An organization can have its own logo on the page.
	raw, err = call("get_orgs_by_user", q.User)
	if orgs, _ := raw.([]any); err != nil || len(orgs) > 0 {
		return nil, errUnsupported
	}
	folder, method := real, "seafile_get_dir_id_by_path"
	if q.Kind == "file" || q.Kind == "thumbnail" {
		folder, method = path.Dir(real), "seafile_get_file_id_by_path"
	}
	// Seahub checks the library root only; the folder check is stricter.
	for _, p := range []string{"/", folder} {
		if _, err := folderPerm(q.Repo, p, q.User); err != nil {
			return nil, err
		}
	}
	raw, err = call(method, q.Repo, real)
	id, _ := raw.(string)
	if err != nil || id == "" {
		return nil, errUnsupported
	}
	out := map[string]any{"name": repo["name"], "head": repo["head-cmmt-id"]}
	switch q.Kind {
	case "thumbnail":
		if q.Token != "" || q.Siblings {
			return nil, errUnsupported
		}
		if _, err := folderPerm(q.Repo, real, q.User); err != nil {
			return nil, err
		}
		return thumbnail(ctx, repo, id, real, q.Size)
	case "page":
		quota, err := call("check_quota", q.Repo, 0)
		if err != nil || quota != float64(0) {
			return nil, errUnsupported
		}
		if out["max"], err = call("get_server_config_int", "fileserver", "max_upload_size"); err != nil {
			return nil, err
		}
	case "list":
		if out["entries"], err = publicEntries(ctx, q.Repo, id); err != nil {
			return nil, err
		}
	case "file":
		// Seahub looks up the time of a file in a shared folder without the folder's own path.
		timed := q.Path
		if timed == "/" {
			timed = real
		}
		if d := dirent(q.Repo, timed); d != nil {
			out["mtime"] = d["mtime"]
		}
		if out["size"], err = call("seafile_get_file_size", repo["store-id"], 1, id); err != nil {
			return nil, err
		}
		if q.Siblings {
			dir, err := call("seafile_get_dir_id_by_path", q.Repo, folder)
			if err != nil || dir == nil {
				return nil, errUnsupported
			}
			if out["entries"], err = publicEntries(ctx, q.Repo, dir); err != nil {
				return nil, err
			}
		}
	default:
		return nil, errUnsupported
	}
	if q.Token == "" {
		return out, nil
	}
	user := q.User
	switch {
	case q.Token == "upload-link" && q.Kind == "page":
		if requireRW(q.Repo, q.User, folder) != nil {
			return nil, errUnsupported
		}
		b, _ := json.Marshal(map[string]string{"parent_dir": strings.TrimSuffix(real, "/") + "/"})
		id = string(b)
	case q.Token == "view" && q.Kind == "file":
		user = ""
	case q.Token == "download-link" && q.Kind == "file":
	default:
		return nil, errUnsupported
	}
	token, err := call("seafile_web_get_access_token", q.Repo, id, q.Token, user, 0)
	if s, _ := token.(string); err != nil || s == "" {
		return nil, errUnsupported
	}
	out["token"] = token
	return out, nil
}

func publicEntries(ctx context.Context, repo string, dir any) ([]map[string]any, error) {
	entries := []map[string]any{}
	for offset := 0; ; offset += 1000 {
		raw, err := rpcclient.Call("seafile_list_dir", repo, dir, offset, 1000)
		if err != nil || ctx.Err() != nil || offset > 50000 {
			return nil, errUnsupported
		}
		items, _ := raw.([]any)
		for _, item := range items {
			d, _ := item.(map[string]any)
			name, _ := d["obj-name"].(string)
			mode, ok := d["mode"].(float64)
			if !ok || name == "" || name == "." || name == ".." || strings.Contains(name, "/") {
				return nil, errUnsupported
			}
			entries = append(entries, map[string]any{"name": name, "id": d["obj-id"], "size": d["size"],
				"mtime": d["mtime"], "dir": int(mode)&0170000 == 0040000})
		}
		if len(items) < 1000 {
			return entries, nil
		}
	}
}

var publicClient = http.Client{Timeout: 2 * time.Second}

// publicLinkInfo answers queryShareLinkInfo for a plain file link without
// Seahub, or returns nil to ask Seahub as before.
func publicLinkInfo(token, cookie, ip, agent string) *ShareLinkInfo {
	if _, err := os.Stat("/opt/webapi/server.js"); err != nil {
		return nil
	}
	req, err := http.NewRequest("GET", "http://127.0.0.1:8094/link/"+url.PathEscape(token), nil)
	if err != nil {
		return nil
	}
	if cookie != "" {
		req.Header.Set("Cookie", cookie)
	}
	rsp, err := publicClient.Do(req)
	if err != nil {
		return nil
	}
	defer rsp.Body.Close()
	var link struct{ User, Repo, Path string }
	if rsp.StatusCode != 200 || json.NewDecoder(rsp.Body).Decode(&link) != nil {
		return nil
	}
	if _, err := webPublic(req.Context(), publicRequest{User: link.User, Repo: link.Repo, Link: link.Path, Path: "/", Kind: "file"}); err != nil {
		return nil
	}
	if agent == "" {
		agent = "Seafile Server" // What Seahub records: the agent of the file server's own request.
	}
	auditPublic(link.Repo, link.Path, ip, agent)
	return &ShareLinkInfo{RepoID: link.Repo, FilePath: link.Path, ShareType: "f"}
}
