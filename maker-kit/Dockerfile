FROM python:3.11-slim

WORKDIR /app
RUN pip install --no-cache-dir \
    pycryptodome==3.24.1 \
    eth-account==0.14.0

COPY deployments/mainnet.dryrun.json /app/deployments/mainnet.dryrun.json
COPY scripts/queue_quoter.py /app/scripts/queue_quoter.py
COPY scripts/maker_bot.py /app/scripts/maker_bot.py
COPY scripts/signer_proxy.py /app/scripts/signer_proxy.py

RUN useradd -m -u 10001 maker
USER maker

ENTRYPOINT ["python", "-u", "/app/scripts/maker_bot.py"]
CMD ["--shadow", "--vault", "0x0000000000000000000000000000000000000001", "--interval", "30"]
