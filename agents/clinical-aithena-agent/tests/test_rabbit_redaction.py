"""RabbitMQ connection URLs must never reach the logs with their password."""
import logging

import pytest

from polus.aithena.clinical_aithena import rabbit

URL = "amqps://clinical-aithena:S3cretPassw0rd@rabbitmq-service.box.svc.cluster.local:5671/?cafile=/etc/aithena-ca/ca.crt"
SECRET = "S3cretPassw0rd"


def test_redact_url_masks_password():
    assert rabbit.redact_url(URL) == (
        "amqps://clinical-aithena:***@rabbitmq-service.box.svc.cluster.local:5671/"
        "?cafile=/etc/aithena-ca/ca.crt"
    )


def test_redact_url_without_credentials_unchanged():
    assert rabbit.redact_url("amqp://localhost/") == "amqp://localhost/"


def test_redact_url_user_only_unchanged():
    assert rabbit.redact_url("amqp://guest@localhost/") == "amqp://guest@localhost/"


class _FakeExchange:
    pass


class _FakeChannel:
    is_closed = False

    async def declare_exchange(self, *a, **k):
        return _FakeExchange()


class _FakeConnection:
    is_closed = False

    async def channel(self):
        return _FakeChannel()


async def test_connect_success_log_has_no_password(monkeypatch, caplog):
    async def fake_connect_robust(url):
        return _FakeConnection()

    monkeypatch.setattr(rabbit.aio_pika, "connect_robust", fake_connect_robust)
    caplog.set_level(logging.DEBUG, logger=rabbit.logger.name)
    await rabbit.RabbitMQPublisher().connect(URL)
    assert "connected" in caplog.text
    assert SECRET not in caplog.text


async def test_connect_failure_log_has_no_password(monkeypatch, caplog):
    async def failing_connect_robust(url):
        raise ConnectionError(f"cannot connect to {url}")

    monkeypatch.setattr(rabbit.aio_pika, "connect_robust", failing_connect_robust)
    caplog.set_level(logging.DEBUG, logger=rabbit.logger.name)
    await rabbit.RabbitMQPublisher().connect(URL)
    assert "failed to connect" in caplog.text
    assert SECRET not in caplog.text
