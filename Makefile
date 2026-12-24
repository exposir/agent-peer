.PHONY: build test test-go test-dashboard test-blackbox

build:
	bash scripts/build.sh bin/peer-bin

test: test-go test-dashboard

test-go:
	go vet ./...
	go test -race ./...

test-dashboard:
	cd dashboard && npm test

test-blackbox: build
	bash tests/orphan.test.sh
	bash tests/peer.test.sh
