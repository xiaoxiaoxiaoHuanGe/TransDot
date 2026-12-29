// The updater runs on demand. No URLs, executable paths or command lines come from the WebView.
package main

import (
	"context"
	"crypto"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	_ "embed"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

//go:embed public.b64
var public string

// Set from package.json at build time. A caller cannot select a lower installed version.
var current string

const primary = "https://tdot.eyyy.top/updates/windows/"
const fallback = "https://raw.githubusercontent.com/xiaoxiaoxiaoHuanGe/TransDot/update-feed/windows/stable.json"
const github = "https://github.com/xiaoxiaoxiaoHuanGe/TransDot/releases/download/v"
const maxFeed = 10240

var invalid = errors.New("更新信息未通过验证")
var network = errors.New("暂时无法连接更新源，请稍后重试")

type Asset struct {
	ABI, URL, SHA256 string
	Size             int64
}
type Manifest struct {
	Schema                       int
	Platform, VersionName, Notes string
	Assets                       []Asset
}
type Cache struct {
	Raw            json.RawMessage
	Next, Later    int64
	Skip, Deferred string
	Failures       int
}
type Result struct {
	Current, Version, Notes, Error string
	Size                           int64
	Ready, Notify, Started         bool
	Delay                          int64
}

func version(s string) (int64, error) {
	parts := strings.Split(s, ".")
	if len(parts) != 3 {
		return 0, invalid
	}
	var id int64
	for _, p := range parts {
		v, e := strconv.Atoi(p)
		if e != nil || v < 0 || v >= 100000 || strconv.Itoa(v) != p {
			return 0, invalid
		}
		id = id*100000 + int64(v)
	}
	return id, nil
}
func parse(raw []byte, pub string) (Manifest, error) {
	var env struct{ Payload, Signature []byte }
	var m Manifest
	if len(raw) > maxFeed || json.Unmarshal(raw, &env) != nil {
		return m, invalid
	}
	der, e := base64.StdEncoding.DecodeString(strings.TrimSpace(pub))
	if e != nil {
		return m, invalid
	}
	pk, e := x509.ParsePKIXPublicKey(der)
	if e != nil {
		return m, invalid
	}
	key, ok := pk.(*rsa.PublicKey)
	h := sha256.Sum256(env.Payload)
	if !ok || rsa.VerifyPKCS1v15(key, crypto.SHA256, h[:], env.Signature) != nil {
		return m, invalid
	}
	if json.Unmarshal(env.Payload, &m) != nil || m.Platform != "windows" || m.Schema != 1 || len(m.Assets) != 1 {
		return m, invalid
	}
	a := m.Assets[0]
	_, e = version(m.VersionName)
	expected := github + m.VersionName + "/TransDot_" + m.VersionName + "_x64-setup.exe"
	hash, err := hex.DecodeString(a.SHA256)
	if e != nil || a.URL != expected || a.ABI != "x64" || a.Size < 1 || a.Size > 256<<20 || err != nil || len(hash) != 32 {
		return m, invalid
	}
	return m, nil
}

var client = &http.Client{CheckRedirect: func(r *http.Request, via []*http.Request) error {
	if len(via) > 5 || r.URL.Scheme != "https" || r.URL.User != nil {
		return invalid
	}
	return nil
}}

func fetch(url string) ([]byte, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	req, e := http.NewRequestWithContext(ctx, "GET", url, nil)
	if e != nil {
		return nil, e
	}
	resp, e := client.Do(req)
	if e != nil {
		return nil, network
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return nil, network
	}
	return io.ReadAll(io.LimitReader(resp.Body, maxFeed+1))
}
func valid(name string, a Asset) bool {
	f, e := os.Open(name)
	if e != nil {
		return false
	}
	defer f.Close()
	h := sha256.New()
	n, e := io.Copy(h, io.LimitReader(f, a.Size+1))
	return e == nil && n == a.Size && hex.EncodeToString(h.Sum(nil)) == a.SHA256
}
func length(path string) int64 {
	if st, e := os.Stat(path); e == nil {
		return st.Size()
	}
	return 0
}
func transfer(url, path string, a Asset, progress func(int64)) error {
	offset := length(path)
	if offset == a.Size && valid(path, a) {
		return nil
	}
	if offset >= a.Size {
		offset = 0
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	idle := time.AfterFunc(45*time.Second, cancel)
	defer idle.Stop()
	req, e := http.NewRequestWithContext(ctx, "GET", url, nil)
	if e != nil {
		return e
	}
	req.Header.Set("Accept-Encoding", "identity")
	if offset > 0 {
		req.Header.Set("Range", fmt.Sprintf("bytes=%d-", offset))
	}
	resp, e := client.Do(req)
	if e != nil {
		return network
	}
	defer resp.Body.Close()
	switch resp.StatusCode {
	case 200:
		offset = 0
	case 206:
		if resp.Header.Get("Content-Range") != fmt.Sprintf("bytes %d-%d/%d", offset, a.Size-1, a.Size) {
			return invalid
		}
	default:
		return network
	}
	if resp.ContentLength >= 0 && resp.ContentLength != a.Size-offset {
		return invalid
	}
	f, e := os.OpenFile(path, os.O_CREATE|os.O_WRONLY, 0600)
	if e != nil {
		return e
	}
	defer f.Close()
	if e = f.Truncate(offset); e != nil {
		return e
	}
	if _, e = f.Seek(offset, 0); e != nil {
		return e
	}
	buf := make([]byte, 65536)
	for {
		n, err := resp.Body.Read(buf)
		if n > 0 {
			idle.Reset(45 * time.Second)
			offset += int64(n)
			if offset > a.Size {
				return invalid
			}
			if _, e = f.Write(buf[:n]); e != nil {
				return e
			}
			progress(offset)
		}
		if err == io.EOF {
			break
		}
		if err != nil {
			return network
		}
	}
	if e = f.Close(); e != nil {
		return e
	}
	if offset != a.Size {
		return network
	}
	if !valid(path, a) {
		os.Remove(path)
		return invalid
	}
	return nil
}
func save(path string, c Cache) error {
	b, e := json.Marshal(c)
	if e != nil {
		return e
	}
	tmp, e := os.CreateTemp(filepath.Dir(path), "feed-*")
	if e != nil {
		return e
	}
	defer os.Remove(tmp.Name())
	_, e = tmp.Write(b)
	err := tmp.Close()
	if e != nil {
		return e
	}
	if err != nil {
		return err
	}
	return os.Rename(tmp.Name(), path)
}
func run(dir, action, current string, out *Result) error {
	installed, e := version(current)
	if e != nil {
		return e
	}
	out.Current = current
	if e = os.MkdirAll(dir, 0700); e != nil {
		return e
	}
	cache := filepath.Join(dir, "feed.json")
	var c Cache
	if b, e := os.ReadFile(cache); e == nil && len(b) < 2*maxFeed {
		if json.Unmarshal(b, &c) != nil {
			c = Cache{}
		}
	}
	m, err := parse(c.Raw, public)
	now := time.Now().Unix()
	if action == "check" || (action == "auto" && (now >= c.Next || c.Next > now+86400)) {
		var failure error
		for _, url := range []string{primary + "stable.json", fallback} {
			raw, e := fetch(url)
			if e != nil {
				failure = e
				continue
			}
			candidate, e := parse(raw, public)
			if e != nil {
				failure = e
				continue
			}
			old, _ := version(m.VersionName)
			next, _ := version(candidate.VersionName)
			if err == nil && next < old {
				failure = invalid
				continue
			}
			c.Raw = raw
			m = candidate
			err = nil
			failure = nil
			break
		}
		if failure != nil {
			c.Failures = min(max(c.Failures, 0)+1, 5)
			c.Next = now + (900 << (c.Failures - 1))
			out.Error = failure.Error()
		} else {
			c.Next = now + 86400
			c.Failures = 0
		}
		if e = save(cache, c); e != nil {
			return e
		}
	}
	out.Delay = c.Next - now
	if err != nil {
		if action == "status" || out.Error != "" || action == "auto" {
			return nil
		}
		return err
	}
	next, _ := version(m.VersionName)
	if next <= installed {
		// Only clean this application's signed artifact after a successful upgrade.
		name := filepath.Join(dir, m.Assets[0].SHA256+".exe")
		os.Remove(name)
		os.Remove(name + ".part")
		return nil
	}
	a := m.Assets[0]
	path := filepath.Join(dir, a.SHA256+".exe")
	out.Version = m.VersionName
	out.Notes = m.Notes
	out.Size = a.Size
	if action == "skip" || action == "later" {
		if action == "skip" {
			c.Skip = out.Version
		} else {
			c.Deferred = out.Version
			c.Later = now + 72*3600
		}
		if e = save(cache, c); e != nil {
			return e
		}
	}
	out.Notify = c.Skip != out.Version && (c.Deferred != out.Version || now >= c.Later)
	out.Ready = valid(path, a)
	if action == "download" && !out.Ready {
		if !hasSpace(dir, a.Size) {
			return errors.New("可用空间不足")
		}
		last := int64(-1)
		progress := func(n int64) {
			pct := n * 100 / a.Size
			if pct != last {
				fmt.Println(pct)
				last = pct
			}
		}
		for _, url := range []string{primary + m.VersionName + "/" + filepath.Base(a.URL), a.URL} {
			e = transfer(url, path+".part", a, progress)
			if e == nil {
				break
			}
		}
		if e != nil {
			return e
		}
		if e = os.Rename(path+".part", path); e != nil {
			return e
		}
		out.Ready = true
	}
	if action == "install" {
		if !out.Ready {
			return invalid
		}
		e = exec.Command(path, "/P", "/R").Start()
		out.Started = e == nil
		return e
	}
	return nil
}
func main() {
	if len(os.Args) != 2 {
		return
	}
	dir, e := os.UserCacheDir()
	var out Result
	if e == nil {
		e = run(filepath.Join(dir, "com.transdot.desktop.light", "updates"), os.Args[1], current, &out)
	}
	if e != nil {
		if errors.Is(e, invalid) || errors.Is(e, network) || e.Error() == "可用空间不足" {
			out.Error = e.Error()
		} else {
			out.Error = "更新未完成，请检查磁盘空间和文件权限"
		}
	}
	json.NewEncoder(os.Stdout).Encode(out)
}
