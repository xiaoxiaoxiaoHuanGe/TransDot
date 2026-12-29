package main

import (
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
)

func TestSignatureAndChannel(t *testing.T) {
	key, _ := rsa.GenerateKey(rand.Reader, 2048)
	der, _ := x509.MarshalPKIXPublicKey(&key.PublicKey)
	pub := base64.StdEncoding.EncodeToString(der)
	m := Manifest{1, "windows", "2.10.0", "", []Asset{{"x64", github + "2.10.0/TransDot_2.10.0_x64-setup.exe", fmt.Sprintf("%064d", 0), 10}}}
	raw, _ := json.Marshal(m)
	h := sha256.Sum256(raw)
	sig, _ := rsa.SignPKCS1v15(rand.Reader, key, crypto.SHA256, h[:])
	buf, _ := json.Marshal(map[string][]byte{"payload": raw, "signature": sig})
	if _, e := parse(buf, pub); e != nil {
		t.Fatal(e)
	}
	if _, e := parse(buf, public); e == nil {
		t.Fatal("wrong key")
	}
	v, _ := version(m.VersionName)
	old, _ := version("2.9.9")
	if v <= old {
		t.Fatal("numeric ordering")
	}
	for _, s := range []string{"2.5", "2.5.1-beta", "../2.5.1", "2.05.4"} {
		if _, e := version(s); e == nil {
			t.Fatal(s)
		}
	}
}
func TestPartialAndCorrupt(t *testing.T) {
	dir := t.TempDir()
	file := filepath.Join(dir, "test.part")
	asset := Asset{Size: 6, SHA256: fmt.Sprintf("%x", sha256.Sum256([]byte("abcdef")))}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/bad" {
			fmt.Fprint(w, "badbad")
			return
		}
		if r.Header.Get("Range") != "bytes=3-" {
			t.Error("range missing")
		}
		w.Header().Set("Content-Range", "bytes 3-5/6")
		w.WriteHeader(206)
		fmt.Fprint(w, "def")
	}))
	defer server.Close()
	os.WriteFile(file, []byte("abc"), 0600)
	if e := transfer(server.URL, file, asset, func(int64) {}); e != nil || !valid(file, asset) {
		t.Fatal("resume", e)
	}
	os.Remove(file)
	if e := transfer(server.URL+"/bad", file, asset, func(int64) {}); e == nil || length(file) > 0 {
		t.Fatal("corrupt accepted")
	}
}

func TestReleaseAndSuppression(t *testing.T) {
	raw, e := os.ReadFile("testdata/2.5.4.json")
	if e != nil {
		t.Fatal(e)
	}
	m, e := parse(raw, public)
	if e != nil || m.VersionName != "2.5.4" {
		t.Fatal(m, e)
	}
	dir := t.TempDir()
	if e = save(filepath.Join(dir, "feed.json"), Cache{Raw: raw}); e != nil {
		t.Fatal(e)
	}
	for _, test := range []struct {
		action, version, want string
		notify                bool
	}{
		{"status", "2.5.3", "2.5.4", true}, {"install", "2.5.3", "2.5.4", true},
		{"later", "2.5.3", "2.5.4", false}, {"skip", "2.5.3", "2.5.4", false},
		{"status", "2.5.4", "", false}, {"status", "3.0.0", "", false},
	} {
		var out Result
		e = run(dir, test.action, test.version, &out)
		if (e != nil) != (test.action == "install") || out.Version != test.want || out.Notify != test.notify || out.Started {
			t.Fatal(out, e)
		}
	}
}
