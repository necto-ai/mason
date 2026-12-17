FROM docker.io/library/ubuntu:24.04
RUN apt-get update \
	&& DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends openssh-server git python3 \
	&& rm -rf /var/lib/apt/lists/* \
	&& mkdir -p /run/sshd
EXPOSE 2222
CMD ["/usr/sbin/sshd", "-D", "-e", "-f", "/fixture/sshd_config"]
