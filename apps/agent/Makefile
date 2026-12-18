VERSION ?= 0.37.1
LDFLAGS := -s -w -X main.version=$(VERSION)

.PHONY: build
build:
	go mod tidy
	CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -buildvcs=false -ldflags "$(LDFLAGS)" -o bin/deployer-agent-linux-amd64 .
	CGO_ENABLED=0 GOOS=linux GOARCH=arm64 go build -buildvcs=false -ldflags "$(LDFLAGS)" -o bin/deployer-agent-linux-arm64 .
	printf %s "$(VERSION)" > bin/version.txt

.PHONY: vet
vet:
	GOOS=linux go vet ./...
